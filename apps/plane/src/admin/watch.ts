import type { Context, Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { z } from 'zod'
import { type AdminDeps, parse, rows } from './context.js'
import { reauthorizeApiKeyAfterWait } from './apiKeys.js'
import { mapPlaneEvent, planeEventHead, type PlaneEventRow } from '../planeEvents.js'
import { sqlFragment } from '../sqlFragment.js'

export const WATCH_PAGE_LIMIT = 200
export const WATCH_MAX_WAIT_SECONDS = 30

/** Query schema shared with the OpenAPI contract. Wire values arrive as
 * strings; the handler converts them after validation. */
export const watchQuery = z
  .object({
    kinds: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe('Comma-separated event kinds to include; omitted returns every kind.'),
    since: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,15})$/)
      .refine((value) => Number.isSafeInteger(Number(value)), 'Cursor is out of range')
      .optional()
      .describe(
        'Return events with seq greater than this cursor. Omitted starts from the current head.'
      ),
    wait: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,2})(\.[0-9]{1,3})?$/)
      .optional()
      .describe('Long-poll seconds, clamped to 0-30; default 0.'),
  })
  .strict()

export const WATCH_EVENT_KIND = /^[a-z][a-z0-9_.-]{0,63}$/

/** 410 `OF_WATCH_CURSOR_EXPIRED`, carrying the current head cursor so the
 * client can relist and resume without another probe. */
export class WatchCursorExpiredError extends OfControlError {
  constructor(readonly head: number) {
    super(
      410,
      'Watch cursor has expired; relist and resume from the head cursor',
      'OF_WATCH_CURSOR_EXPIRED'
    )
    this.name = 'WatchCursorExpiredError'
  }

  get responseFields(): { cursor: number; headCursor: number } {
    return { cursor: this.head, headCursor: this.head }
  }
}

export function parseWatchKinds(raw: string | undefined): string[] | null {
  if (raw === undefined) return null
  const parts = raw.split(',').map((part) => part.trim())
  if (parts.length === 0 || parts.some((part) => !WATCH_EVENT_KIND.test(part))) {
    throw new OfControlError(400, 'Invalid kinds: expected comma-separated event kinds')
  }
  const unique = [...new Set(parts)]
  if (unique.length > 32) throw new OfControlError(400, 'Invalid kinds: at most 32 kinds')
  return unique
}

export function parseWatchWaitSeconds(raw: string | undefined): number {
  if (raw === undefined) return 0
  const seconds = Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new OfControlError(400, 'Invalid wait: expected seconds between 0 and 30')
  }
  return Math.min(seconds, WATCH_MAX_WAIT_SECONDS)
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function watchTeamScope(c: Context, deps: AdminDeps): Promise<string[] | null> {
  const member = c.get('member') as { login?: unknown } | undefined
  if (!member?.login) return null
  const grants = await rows(
    deps,
    'select team_id from plane_team_members where login=$1 order by team_id',
    [String(member.login)]
  )
  let teams = grants.map((row) => String(row.team_id))
  const keyTeams = c.get('memberApiKey')?.teams
  if (keyTeams) {
    const allowed = new Set(keyTeams)
    teams = teams.filter((team) => allowed.has(team))
  }
  if (teams.length === 0) {
    throw new OfControlError(403, 'Membership does not grant this operation')
  }
  return teams
}

async function reauthorizeWatchAfterWait(c: Context, deps: AdminDeps): Promise<void> {
  await reauthorizeApiKeyAfterWait(c, deps)
  const member = c.get('member') as { login?: unknown; credentialHash?: unknown } | undefined
  if (member?.login && typeof member.credentialHash === 'string') {
    const [row] = await rows(
      deps,
      `select 1 from plane_members
        where login=$1 and credential_hash=$2 and revoked_at is null`,
      [String(member.login), member.credentialHash]
    )
    if (!row) throw new OfControlError(401, 'Invalid management token')
  }
  const memberKey = c.get('memberApiKey')
  if (memberKey) {
    const [row] = await rows(
      deps,
      `select k.id,
              coalesce((select enabled from plane_member_api_key_policy where id=1), true) as enabled
         from plane_member_api_keys k
         join plane_members m on m.login=k.login and m.revoked_at is null
        where k.id=$1 and k.revoked_at is null and k.expires_at>now()`,
      [memberKey.id]
    )
    if (!row) throw new OfControlError(401, 'Invalid management token')
    if (row.enabled === false) {
      throw new OfControlError(
        403,
        'Member API keys are disabled by the operator policy',
        'OF_MEMBER_API_KEYS_DISABLED'
      )
    }
  }
}

interface WatchSnapshotRow {
  floor_seq: string | number | null
  max_seq: string | number | null
  seq: string | number | null
  kind: string | null
  resource_kind: string | null
  resource_id: string | null
  team_id: string | null
  payload: unknown
  created_at: Date | string | null
}

/** Read the retention floor, safe head and page in one statement so they all
 * come from the same snapshot. A retention sweep either commits before the
 * snapshot (advancing the floor) or after it (leaving the page rows visible),
 * so a nonempty page cannot silently miss pruned rows. */
async function readWatchSnapshot(
  deps: AdminDeps,
  since: number | null,
  kinds: readonly string[] | null,
  teams: readonly string[] | null
): Promise<{ head: number; floor: number; events: PlaneEventRow[] }> {
  const values: unknown[] = [since === null ? null : String(since)]
  const where = ['commit_seq > coalesce($1::bigint, (select max_seq from head))']
  if (kinds) {
    values.push(kinds)
    where.push(`kind = any($${values.length}::text[])`)
  }
  if (teams) {
    values.push(teams)
    where.push(`team_id = any($${values.length}::text[])`)
  }
  values.push(WATCH_PAGE_LIMIT)
  const { rows } = await deps.pool.query<WatchSnapshotRow>(
    `with head as (
       select (select floor_seq from plane_event_retention where id=true) as floor_seq,
              (select max(commit_seq) from plane_events) as max_seq
     ), page as (
       select commit_seq as seq, kind, resource_kind, resource_id, team_id, payload, created_at
         from plane_events
        where ${sqlFragment(where.join(' and '))}
        order by commit_seq asc
        limit $${sqlFragment(values.length)}
     )
     select h.floor_seq, h.max_seq,
            p.seq, p.kind, p.resource_kind, p.resource_id, p.team_id, p.payload, p.created_at
       from head h
       left join page p on true
      order by p.seq asc`,
    values
  )
  const first = rows[0]
  const { head, floor } = planeEventHead(first?.floor_seq, first?.max_seq)
  const events: PlaneEventRow[] = []
  for (const row of rows) {
    if (row.seq === null) continue
    events.push({
      seq: row.seq,
      kind: row.kind ?? '',
      resource_kind: row.resource_kind ?? '',
      resource_id: row.resource_id ?? '',
      team_id: row.team_id ?? null,
      payload: row.payload ?? {},
      created_at: row.created_at ?? '',
    })
  }
  return { head, floor, events }
}

export function registerWatch(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/watch', async (c) => {
    const query = parse(watchQuery, c.req.query())
    const kinds = parseWatchKinds(query.kinds)
    const waitMs = parseWatchWaitSeconds(query.wait) * 1000
    const teams = await watchTeamScope(c, deps)
    const deadline = Date.now() + waitMs
    const signal = c.req.raw.signal
    let cursor: number | null = query.since === undefined ? null : Number(query.since)
    let delayMs = 100
    let waited = false
    for (;;) {
      const snapshot = await readWatchSnapshot(deps, cursor, kinds, teams)
      if (cursor === null) cursor = snapshot.head
      if (cursor < snapshot.floor - 1) throw new WatchCursorExpiredError(snapshot.head)
      let events = snapshot.events
      const lastEvent = events.at(-1)
      const lastSeq = lastEvent === undefined ? undefined : Number(lastEvent.seq)
      const nextCursor =
        events.length === WATCH_PAGE_LIMIT && lastSeq !== undefined
          ? lastSeq
          : Math.max(cursor, snapshot.head, lastSeq ?? cursor)
      if (events.length > 0 || Date.now() >= deadline || signal?.aborted) {
        if (waited) {
          await reauthorizeWatchAfterWait(c, deps)
          if (teams) {
            const freshTeams = (await watchTeamScope(c, deps)) ?? []
            events = events.filter(
              (event) => event.team_id !== null && freshTeams.includes(String(event.team_id))
            )
          }
        }
        return c.json({
          data: { events: events.map(mapPlaneEvent), cursor: nextCursor },
        })
      }
      cursor = Math.max(cursor, snapshot.head)
      waited = true
      await sleepUnlessAborted(delayMs, signal)
      delayMs = Math.min(delayMs * 2, 500)
    }
  })
}
