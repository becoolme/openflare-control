import type { WrittenLogRecord } from './types.js'

/**
 * Wire shape of one observability log row. The query API and the batched
 * exporter deliberately share this projection so an export carries exactly
 * the fields the query API would show — no extra store internals and no
 * filtering or transformation pipeline of its own.
 */
export function observabilityLogRecord(row: WrittenLogRecord): Record<string, unknown> {
  return {
    id: row.id,
    cursor: row.id,
    cellId: row.cellId,
    workerId: row.workerId,
    teamId: row.teamId,
    bootId: row.bootId,
    seq: row.seq,
    tsMs: row.tsMs,
    level: row.level,
    kind: row.kind,
    message: row.message,
    outcome: row.outcome,
    status: row.status,
    code: row.code,
    truncated: row.truncated,
    invocationId: row.invocationId,
    meta: row.meta,
    fields: row.fields,
    trigger: row.trigger,
    method: row.method,
    url: row.url,
    cpuMs: row.cpuMs,
    wallMs: row.wallMs,
    scriptVersion: row.scriptVersion,
    clientIp: row.clientIp,
    country: row.country,
    asn: row.asn,
  }
}

export function logRecordLine(row: WrittenLogRecord): string {
  return JSON.stringify(observabilityLogRecord(row))
}
