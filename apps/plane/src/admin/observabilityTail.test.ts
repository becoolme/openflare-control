/**
 * Live log tail re-authorization: a tail opened by a member session, a direct
 * member credential, a member API key, an operator API key or a worker token
 * must end at the next heartbeat once the presenting credential is revoked,
 * expires, loses its scope, or the team grant behind the captured scope is
 * removed. The fake pool mirrors the SQL predicates the per-request
 * authorizers use (revoked/expired rows return no row) over mutable state, so
 * each test flips one fact after a valid baseline.
 */
import { Hono, type Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type AdminDeps } from './context.js'
import { adminCredentialFingerprint } from './authSessions.js'
import {
  registerObservability,
  tailAuthorizationStillValid,
  TAIL_HEARTBEAT_MS,
  TAIL_QUEUE_BYTES,
  type TailPrincipalSnapshot,
} from './observability.js'
import { TailHub, type WrittenLogRecord } from '../logstore/index.js'

const LOGIN = 'alice'

interface FakeState {
  teams: string[]
  credentialHash: string
  memberRevoked: boolean
  hasFactor: boolean
  session: { revoked: boolean; fingerprint: string } | null
  memberKey: {
    revoked: boolean
    expired: boolean
    scopes: string[]
    teamIds: string[] | null
  } | null
  /** null: no policy row (the feature defaults to enabled). */
  memberKeyPolicyEnabled: boolean | null
  apiKey: { revoked: boolean; expired: boolean; scopes: string[] } | null
  workerToken: { revoked: boolean; expired: boolean; scopes: string[] } | null
}

function baseState(): FakeState {
  return {
    teams: ['team-a', 'team-b'],
    credentialHash: 'cred-hash-1',
    memberRevoked: false,
    hasFactor: false,
    session: { revoked: false, fingerprint: 'cred-hash-1' },
    memberKey: { revoked: false, expired: false, scopes: ['observability:read'], teamIds: null },
    memberKeyPolicyEnabled: true,
    apiKey: { revoked: false, expired: false, scopes: ['observability:read'] },
    workerToken: { revoked: false, expired: false, scopes: ['logs:read'] },
  }
}

function fakePool(state: FakeState) {
  return {
    query: async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => {
      if (sql.includes('plane_member_api_key_policy'))
        return {
          rows:
            state.memberKeyPolicyEnabled == null ? [] : [{ enabled: state.memberKeyPolicyEnabled }],
        }
      if (sql.includes('plane_console_sessions')) {
        // authorizeSession's join: the session lives only while its
        // fingerprint is still the member's current, unrevoked credential.
        if (!state.session || state.session.revoked || state.memberRevoked) return { rows: [] }
        if (state.session.fingerprint !== state.credentialHash && sql.includes('plane_members'))
          return { rows: [] }
        // Admin sessions join the `admin` owner user (no password yet).
        if (sql.includes('plane_users'))
          return {
            rows: [
              {
                credential_fingerprint: state.session.fingerprint,
                user_login: 'admin',
                user_epoch: 'epoch-1',
                user_has_password: false,
              },
            ],
          }
        return { rows: [{ credential_fingerprint: state.session.fingerprint }] }
      }
      if (sql.includes('plane_member_api_keys')) {
        const key = state.memberKey
        if (!key || key.revoked || key.expired || state.memberRevoked) return { rows: [] }
        return { rows: [{ scopes: key.scopes, team_ids: key.teamIds }] }
      }
      if (sql.includes('plane_team_members'))
        return { rows: state.teams.map((team_id) => ({ team_id })) }
      if (sql.includes('plane_mfa_totp') || sql.includes('plane_mfa_passkeys'))
        return { rows: [{ present: state.hasFactor }] }
      if (sql.includes('plane_step_up_policy')) return { rows: [] }
      if (sql.includes('plane_worker_tokens')) {
        const token = state.workerToken
        if (!token || token.revoked || token.expired) return { rows: [] }
        return { rows: [{ scopes: token.scopes }] }
      }
      if (sql.includes('plane_api_keys')) {
        const key = state.apiKey
        if (!key || key.revoked || key.expired) return { rows: [] }
        return { rows: [{ scopes: key.scopes }] }
      }
      if (sql.includes('plane_members')) {
        if (state.memberRevoked) return { rows: [] }
        return { rows: [{ credential_hash: state.credentialHash }] }
      }
      return { rows: [] }
    },
  }
}

function makeDeps(state: FakeState, tailHub = new TailHub()): AdminDeps {
  return {
    pool: fakePool(state),
    tailHub,
    adminToken: 'tail-admin-token-for-tests',
    consolePassword: 'tail-console-password-for-tests',
    logstore: {
      query: () => ({ logs: [], hasMore: false, nextCursor: null }),
      observabilitySettings: () => ({ requestBody: 'allow', logRetentionDays: 7 }),
    },
  } as unknown as AdminDeps
}

const memberKeySnapshot: TailPrincipalSnapshot = {
  scopeTeamIds: ['team-a'],
  memberLogin: LOGIN,
  memberCredentialHash: 'cred-hash-1',
  memberKeyId: 'key-1',
}

const memberSessionSnapshot: TailPrincipalSnapshot = {
  scopeTeamIds: ['team-a', 'team-b'],
  memberLogin: LOGIN,
  memberCredentialHash: 'cred-hash-1',
  consoleSession: { idHash: 'session-hash-1', kind: 'member', login: LOGIN },
}

const directMemberSnapshot: TailPrincipalSnapshot = {
  scopeTeamIds: ['team-a'],
  memberLogin: LOGIN,
  memberCredentialHash: 'cred-hash-1',
  directMemberBasic: false,
}

describe('tailAuthorizationStillValid', () => {
  it('keeps a member API key tail alive only while the key, policy, scopes and team grant hold', async () => {
    const cases: Array<[string, (state: FakeState) => void, boolean]> = [
      ['valid baseline', () => {}, true],
      ['key revoked', (s) => (s.memberKey!.revoked = true), false],
      ['key expired', (s) => (s.memberKey!.expired = true), false],
      ['key deleted', (s) => (s.memberKey = null), false],
      ['policy disabled', (s) => (s.memberKeyPolicyEnabled = false), false],
      ['member revoked', (s) => (s.memberRevoked = true), false],
      ['scope narrowed away', (s) => (s.memberKey!.scopes = ['teams:read']), false],
      ['wildcard scope', (s) => (s.memberKey!.scopes = ['*']), true],
      ['team grant removed', (s) => (s.teams = ['team-b']), false],
      ['all team grants removed', (s) => (s.teams = []), false],
      ['key subset excludes the scoped team', (s) => (s.memberKey!.teamIds = ['team-b']), false],
      ['key subset includes the scoped team', (s) => (s.memberKey!.teamIds = ['team-a']), true],
      ['key subset empty', (s) => (s.memberKey!.teamIds = []), false],
    ]
    for (const [name, mutate, expected] of cases) {
      const state = baseState()
      mutate(state)
      expect(await tailAuthorizationStillValid(makeDeps(state), memberKeySnapshot), name).toBe(
        expected
      )
    }
    // No policy row defaults to enabled, as at authentication time.
    const noPolicyRow = baseState()
    noPolicyRow.memberKeyPolicyEnabled = null
    expect(await tailAuthorizationStillValid(makeDeps(noPolicyRow), memberKeySnapshot)).toBe(true)
  })

  it('keeps a member session tail only while the session and its fingerprint hold', async () => {
    const valid = baseState()
    expect(await tailAuthorizationStillValid(makeDeps(valid), memberSessionSnapshot)).toBe(true)

    const revokedSession = baseState()
    revokedSession.session!.revoked = true
    expect(await tailAuthorizationStillValid(makeDeps(revokedSession), memberSessionSnapshot)).toBe(
      false
    )

    const rotated = baseState()
    rotated.credentialHash = 'cred-hash-2'
    expect(await tailAuthorizationStillValid(makeDeps(rotated), memberSessionSnapshot)).toBe(false)

    const revokedMember = baseState()
    revokedMember.memberRevoked = true
    expect(await tailAuthorizationStillValid(makeDeps(revokedMember), memberSessionSnapshot)).toBe(
      false
    )

    const removedTeam = baseState()
    removedTeam.teams = ['team-a']
    expect(await tailAuthorizationStillValid(makeDeps(removedTeam), memberSessionSnapshot)).toBe(
      false
    )

    // The fingerprint changed under a live session row (credential rotated
    // and the session re-keyed): the snapshot no longer matches.
    const rekeyed = baseState()
    rekeyed.session!.fingerprint = 'cred-hash-2'
    rekeyed.credentialHash = 'cred-hash-2'
    expect(await tailAuthorizationStillValid(makeDeps(rekeyed), memberSessionSnapshot)).toBe(false)
  })

  it('keeps an admin session tail only while its credential fingerprint holds', async () => {
    const snapshot: TailPrincipalSnapshot = {
      consoleSession: { idHash: 'admin-session-hash', kind: 'admin', login: 'admin' },
    }
    const state = baseState()
    const deps = makeDeps(state)
    state.session = { revoked: false, fingerprint: adminCredentialFingerprint(deps)! }
    expect(await tailAuthorizationStillValid(deps, snapshot)).toBe(true)

    const revoked = baseState()
    revoked.session = { revoked: true, fingerprint: state.session!.fingerprint }
    expect(await tailAuthorizationStillValid(makeDeps(revoked), snapshot)).toBe(false)

    const rotatedState = baseState()
    rotatedState.session = { revoked: false, fingerprint: state.session!.fingerprint }
    const rotatedDeps = makeDeps(rotatedState)
    rotatedDeps.consolePassword = 'a-different-console-password'
    expect(await tailAuthorizationStillValid(rotatedDeps, snapshot)).toBe(false)
  })

  it('keeps a direct member credential tail only while the credential is current and usable', async () => {
    expect(await tailAuthorizationStillValid(makeDeps(baseState()), directMemberSnapshot)).toBe(
      true
    )

    const rotated = baseState()
    rotated.credentialHash = 'cred-hash-2'
    expect(await tailAuthorizationStillValid(makeDeps(rotated), directMemberSnapshot)).toBe(false)

    const revoked = baseState()
    revoked.memberRevoked = true
    expect(await tailAuthorizationStillValid(makeDeps(revoked), directMemberSnapshot)).toBe(false)

    const enrolled = baseState()
    enrolled.hasFactor = true
    expect(await tailAuthorizationStillValid(makeDeps(enrolled), directMemberSnapshot)).toBe(false)
    expect(
      await tailAuthorizationStillValid(makeDeps(enrolled), {
        ...directMemberSnapshot,
        directMemberBasic: true,
      })
    ).toBe(false)
  })

  it('keeps operator key and worker token tails only while unrevoked, unexpired and in scope', async () => {
    const apiKeySnapshot: TailPrincipalSnapshot = { apiKeyId: 'op-key-1' }
    expect(await tailAuthorizationStillValid(makeDeps(baseState()), apiKeySnapshot)).toBe(true)
    const revokedKey = baseState()
    revokedKey.apiKey!.revoked = true
    expect(await tailAuthorizationStillValid(makeDeps(revokedKey), apiKeySnapshot)).toBe(false)
    const expiredKey = baseState()
    expiredKey.apiKey!.expired = true
    expect(await tailAuthorizationStillValid(makeDeps(expiredKey), apiKeySnapshot)).toBe(false)
    const rescoped = baseState()
    rescoped.apiKey!.scopes = ['teams:read']
    expect(await tailAuthorizationStillValid(makeDeps(rescoped), apiKeySnapshot)).toBe(false)

    const workerSnapshot: TailPrincipalSnapshot = {
      workerToken: { id: 'worker-token-1', workerId: 'team-a:api' },
    }
    expect(await tailAuthorizationStillValid(makeDeps(baseState()), workerSnapshot)).toBe(true)
    const revokedToken = baseState()
    revokedToken.workerToken!.revoked = true
    expect(await tailAuthorizationStillValid(makeDeps(revokedToken), workerSnapshot)).toBe(false)
    const rescopedToken = baseState()
    rescopedToken.workerToken!.scopes = ['metrics:read']
    expect(await tailAuthorizationStillValid(makeDeps(rescopedToken), workerSnapshot)).toBe(false)
  })

  it('lets a master-token tail run: it carries no revocable database state', async () => {
    expect(await tailAuthorizationStillValid(makeDeps(baseState()), {})).toBe(true)
  })
})

function logRecord(overrides: Partial<WrittenLogRecord> = {}): WrittenLogRecord {
  return {
    id: '2026-01-10:1',
    cellId: 'cell-1',
    day: '2026-01-10',
    rowId: 1,
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq: 1,
    tsMs: Date.now(),
    level: 'info',
    kind: 'log',
    message: 'tail-marker',
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    meta: null,
    fields: null,
    trigger: null,
    method: null,
    url: null,
    cpuMs: null,
    wallMs: null,
    scriptVersion: null,
    clientIp: null,
    country: null,
    asn: null,
    ...overrides,
  }
}

const decode = (chunk: Uint8Array | undefined) =>
  new TextDecoder().decode(chunk ?? new Uint8Array())

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve()
}

function tailApp(state: FakeState, hub: TailHub, principal: (c: Context) => void) {
  const app = new Hono()
  app.onError((err, c) =>
    c.json(
      { error: { message: err.message } },
      (err instanceof OfControlError ? err.status : 500) as 400
    )
  )
  app.use('*', async (c, next) => {
    principal(c)
    await next()
  })
  registerObservability(app, makeDeps(state, hub))
  return app
}

function asMemberKey(c: Context): void {
  c.set('member', { login: LOGIN, credentialHash: 'cred-hash-1' })
  c.set('memberApiKey', {
    id: 'key-1',
    login: LOGIN,
    label: 'tail automation',
    prefix: 'ofp_tail',
    scopes: ['observability:read'],
    teams: null,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
    lastUsedAt: null,
  })
}

function asMemberSession(c: Context): void {
  c.set('member', { login: LOGIN, credentialHash: 'cred-hash-1' })
  c.set('consoleSession', {
    idHash: 'session-hash-1',
    kind: 'member',
    login: LOGIN,
    aal: 2,
    pending: false,
    hasFactor: false,
    stepUpAgeSeconds: null,
    enrollmentRequired: false,
    ip: null,
  })
}

function asSubsetMemberKey(c: Context): void {
  c.set('member', { login: LOGIN, credentialHash: 'cred-hash-1' })
  c.set('memberApiKey', {
    id: 'key-1',
    login: LOGIN,
    label: 'subset',
    prefix: 'ofp_tail',
    scopes: ['observability:read'],
    teams: ['team-a'],
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
    lastUsedAt: null,
  })
}

describe('live tail stream', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('delivers records, then closes at the next heartbeat after the member key is revoked', async () => {
    vi.useFakeTimers()
    const hub = new TailHub()
    const state = baseState()
    const app = tailApp(state, hub, asMemberKey)
    const res = await app.request('/api/v1/observability/tail?team=team-a', {
      headers: { authorization: 'Bearer ofp_tail' },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      expect(decode((await reader.read()).value)).toContain(': connected')
      hub.publish([logRecord({ message: 'before-revocation' })])
      expect(decode((await reader.read()).value)).toContain('before-revocation')
      expect(hub.size).toBe(1)

      state.memberKey!.revoked = true
      await vi.advanceTimersByTimeAsync(TAIL_HEARTBEAT_MS)
      await flushMicrotasks()

      expect((await reader.read()).done).toBe(true)
      expect(hub.size).toBe(0)
    } finally {
      await reader.cancel().catch(() => {})
    }
  })

  it('keeps streaming across a valid heartbeat and closes when the team grant is removed', async () => {
    vi.useFakeTimers()
    const hub = new TailHub()
    const state = baseState()
    const app = tailApp(state, hub, asMemberSession)
    const res = await app.request('/api/v1/observability/tail?team=team-a', {
      headers: { authorization: 'Session ofs_tail' },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      expect(decode((await reader.read()).value)).toContain(': connected')

      await vi.advanceTimersByTimeAsync(TAIL_HEARTBEAT_MS)
      await flushMicrotasks()
      expect(decode((await reader.read()).value)).toContain(': heartbeat')

      hub.publish([logRecord({ message: 'still-authorized' })])
      expect(decode((await reader.read()).value)).toContain('still-authorized')

      state.teams = ['team-b']
      await vi.advanceTimersByTimeAsync(TAIL_HEARTBEAT_MS)
      await flushMicrotasks()
      expect((await reader.read()).done).toBe(true)
      expect(hub.size).toBe(0)
    } finally {
      await reader.cancel().catch(() => {})
    }
  })

  it('drops frames a stalled consumer never reads and reports the count', async () => {
    vi.useFakeTimers()
    const hub = new TailHub()
    const state = baseState()
    const app = tailApp(state, hub, asMemberKey)
    const res = await app.request('/api/v1/observability/tail?team=team-a', {
      headers: { authorization: 'Bearer ofp_tail' },
    })
    const reader = res.body!.getReader()
    try {
      expect(decode((await reader.read()).value)).toContain(': connected')
      // One frame larger than the tail's bounded queue fills it while the
      // consumer is not reading, so the next frame has nowhere to go.
      const huge = 'x'.repeat(TAIL_QUEUE_BYTES + 1024)
      hub.publish([logRecord({ message: huge })])
      hub.publish([logRecord({ id: '2026-01-10:2', seq: 2, message: 'not-buffered' })])
      // Drain the queued frame; the next window can now report the drop.
      expect(decode((await reader.read()).value)).toContain(huge.slice(0, 32))
      await vi.advanceTimersByTimeAsync(1000)
      hub.publish([logRecord({ id: '2026-01-10:3', seq: 3, message: 'after-drop' })])
      const notice = decode((await reader.read()).value)
      expect(notice).toContain('event: dropped')
      expect(notice).toContain('"count":1')
      // Only the frames that fit are ever delivered: the dropped one was not
      // buffered in the stream, so the live frame follows the notice.
      expect(decode((await reader.read()).value)).toContain('after-drop')
    } finally {
      await reader.cancel().catch(() => {})
    }
  })

  it('holds back internal poll records unless kind=internal is requested', async () => {
    vi.useFakeTimers()
    const hub = new TailHub()
    const state = baseState()
    const app = tailApp(state, hub, asMemberKey)
    const poll = {
      id: '2026-01-10:2',
      seq: 2,
      kind: 'outcome',
      message: 'GET http://of-wu/of/waituntil',
      meta: { url: 'http://of-wu/of/waituntil' },
    } as Partial<WrittenLogRecord>

    const res = await app.request('/api/v1/observability/tail?team=team-a', {
      headers: { authorization: 'Bearer ofp_tail' },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      expect(decode((await reader.read()).value)).toContain(': connected')
      hub.publish([logRecord(poll), logRecord({ id: '2026-01-10:3', seq: 3, message: 'app-row' })])
      const chunk = decode((await reader.read()).value)
      expect(chunk).toContain('app-row')
      expect(chunk).not.toContain('waituntil')
    } finally {
      await reader.cancel().catch(() => {})
    }

    const internalRes = await app.request('/api/v1/observability/tail?team=team-a&kind=internal', {
      headers: { authorization: 'Bearer ofp_tail' },
    })
    expect(internalRes.status).toBe(200)
    const internalReader = internalRes.body!.getReader()
    try {
      expect(decode((await internalReader.read()).value)).toContain(': connected')
      hub.publish([
        logRecord({ id: '2026-01-10:4', seq: 4, message: 'app-row-2' }),
        logRecord({ ...poll, id: '2026-01-10:5', seq: 5 }),
      ])
      const chunk = decode((await internalReader.read()).value)
      expect(chunk).toContain('waituntil')
      expect(chunk).not.toContain('app-row-2')
    } finally {
      await internalReader.cancel().catch(() => {})
    }
  })

  it('intersects the member key team subset when the tail scope is computed', async () => {
    const hub = new TailHub()
    const state = baseState()
    state.memberKey!.teamIds = ['team-a']
    const app = tailApp(state, hub, asSubsetMemberKey)

    const denied = await app.request('/api/v1/observability/tail?team=team-b', {
      headers: { authorization: 'Bearer ofp_tail' },
    })
    expect(denied.status).toBe(403)

    const res = await app.request('/api/v1/observability/tail', {
      headers: { authorization: 'Bearer ofp_tail' },
    })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    try {
      expect(decode((await reader.read()).value)).toContain(': connected')
      hub.publish([logRecord({ teamId: 'team-b', workerId: 'team-b:api', message: 'team-b-leak' })])
      hub.publish([logRecord({ id: '2026-01-10:2', seq: 2, message: 'team-a-ok' })])
      const chunk = decode((await reader.read()).value)
      expect(chunk).toContain('team-a-ok')
      expect(chunk).not.toContain('team-b-leak')
    } finally {
      await reader.cancel().catch(() => {})
    }
  })
})
