import type { Pool, PoolClient } from 'pg'
import type { OfStorePublicationDetail } from 'openflare-control'
import { mapPublication, type Row } from './storeRows.js'

type Queryable = Pool | PoolClient

async function queryRows(db: Queryable, sql: string, params: unknown[] = []): Promise<Row[]> {
  const result = await db.query(sql, params)
  return result.rows as Row[]
}

export async function publicationByRevision(
  db: Queryable,
  cellId: string,
  revision: number
): Promise<OfStorePublicationDetail | null> {
  const [row] = await queryRows(
    db,
    'select * from plane_publications where cell_id=$1 and revision=$2',
    [cellId, revision]
  )
  return row ? mapPublication(row) : null
}

export async function latestPublicationForCell(
  db: Queryable,
  cellId: string
): Promise<OfStorePublicationDetail | null> {
  const [row] = await queryRows(
    db,
    'select * from plane_publications where cell_id=$1 order by revision desc limit 1',
    [cellId]
  )
  return row ? mapPublication(row) : null
}

export function publicationExpired(publication: OfStorePublicationDetail, now: Date): boolean {
  return (
    ['PENDING', 'ACKED', 'PARTIAL'].includes(publication.ackStatus) &&
    publication.expiresAt.getTime() <= now.getTime()
  )
}

export function publicationFailureReason(
  publication: OfStorePublicationDetail,
  cellId: string,
  now: Date
): string | null {
  const reasonSuffix = publication.ackReason ? `: ${publication.ackReason}` : ''
  if (publication.ackStatus === 'REJECTED') {
    return (
      `Target cell ${cellId} rejected publication revision ${publication.revision}` + reasonSuffix
    )
  }
  if (publication.ackStatus === 'EXPIRED' || publicationExpired(publication, now)) {
    return (
      `Target cell ${cellId} publication revision ${publication.revision} expired before ` +
      'the cell acknowledged it'
    )
  }
  return null
}

export async function markPublicationExpired(
  client: PoolClient,
  publication: OfStorePublicationDetail
): Promise<void> {
  if (publication.ackStatus !== 'PENDING') return
  await client.query(
    `update plane_publications
        set ack_status='EXPIRED', ack_reason=$3
      where cell_id=$1 and revision=$2 and ack_status='PENDING'`,
    [
      publication.cellId,
      publication.revision,
      'worker move target publication expired before the cell acknowledged this revision',
    ]
  )
}
