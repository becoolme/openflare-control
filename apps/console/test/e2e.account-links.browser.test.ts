// @vitest-environment node
/**
 * Browser end-to-end coverage for the account-link console flow. The real
 * console server and real generated SPA run against an in-process plane
 * implementing the invite/reset contract: this exercises every console hop,
 * cookie, form and redirect exactly as a browser does, without needing the
 * Postgres fixture the plane's own API tests already use.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser } from 'playwright'

const run = existsSync(join(process.cwd(), '.output/public/index.html'))
const ADMIN_PASSWORD = 'account-links-admin-password'
const MEMBER_PASSWORD = 'correct horse battery'
const RESET_PASSWORD = 'a different correct horse'

interface FakeUser {
  login: string
  email: string
  displayName: string | null
  role: 'owner' | 'admin' | 'member'
  password: string
}

interface FakeInvite {
  id: string
  token: string
  email: string
  platformRole: 'admin' | 'member'
  teamId: string | null
  teamRole: 'deployer' | 'viewer' | null
  createdBy: string
  createdAt: string
  expiresAt: string
  acceptedBy: string | null
  acceptedAt: string | null
  revokedAt: string | null
}

interface FakeReset {
  token: string
  login: string
  expiresAt: string
  usedAt: string | null
}

function readBody(req: IncomingMessage) {
  return new Promise<string>((resolve) => {
    let body = ''
    req.on('data', (chunk) => (body += String(chunk)))
    req.on('end', () => resolve(body))
  })
}

function mapUser(user: FakeUser) {
  return {
    login: user.login,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    disabled: false,
    disabledAt: null,
    hasPassword: true,
    hasSecondFactor: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'admin',
    lastSignInAt: null,
    passwordUpdatedAt: null,
  }
}

function mapInvite(invite: FakeInvite) {
  return {
    id: invite.id,
    email: invite.email,
    platformRole: invite.platformRole,
    teamId: invite.teamId,
    teamRole: invite.teamRole,
    status: invite.acceptedAt
      ? 'accepted'
      : invite.revokedAt
        ? 'revoked'
        : new Date(invite.expiresAt).getTime() <= Date.now()
          ? 'expired'
          : 'pending',
    createdBy: invite.createdBy,
    createdAt: invite.createdAt,
    expiresAt: invite.expiresAt,
    acceptedBy: invite.acceptedBy,
    acceptedAt: invite.acceptedAt,
    revokedAt: invite.revokedAt,
  }
}

function startFakePlane() {
  const users = new Map<string, FakeUser>([
    [
      'admin',
      {
        login: 'admin',
        email: 'admin@example.com',
        displayName: 'Administrator',
        role: 'owner',
        password: ADMIN_PASSWORD,
      },
    ],
  ])
  const sessions = new Map<string, { kind: 'admin' | 'member'; login: string }>()
  const invites = new Map<string, FakeInvite>()
  const inviteTokens = new Map<string, FakeInvite>()
  const resetTokens = new Map<string, FakeReset>()
  let lastResetToken = ''

  const send = (res: import('node:http').ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  const error = (
    res: import('node:http').ServerResponse,
    status: number,
    code: string,
    message: string
  ) => send(res, status, { data: null, error: { code, message } })
  const sessionPrincipal = (req: IncomingMessage) => {
    const token = req.headers.authorization?.replace(/^Session /, '') ?? ''
    return sessions.get(token) ?? null
  }
  const requireSession = (req: IncomingMessage, res: import('node:http').ServerResponse) => {
    if (sessionPrincipal(req)) return true
    error(res, 401, 'OF_SESSION_REQUIRED', 'A session is required')
    return false
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://plane.local')
    const method = req.method ?? 'GET'
    const body =
      method === 'GET' || method === 'HEAD' ? {} : JSON.parse((await readBody(req)) || '{}')

    if (method === 'POST' && url.pathname === '/api/v1/auth/sign-in') {
      const user = users.get(String(body.login ?? ''))
      if (!user || user.password !== body.password) {
        return error(res, 401, 'OF_INVALID_CREDENTIALS', 'Invalid login or password')
      }
      const token = 'ofs_' + randomBytes(32).toString('hex')
      const principal = {
        kind: user.role === 'member' ? ('member' as const) : ('admin' as const),
        login: user.login,
      }
      sessions.set(token, principal)
      return send(res, 201, {
        data: {
          token,
          principal,
          session: { expiresAt: new Date(Date.now() + 3600_000).toISOString() },
          secondFactorRequired: false,
          secondFactorMethods: [],
        },
      })
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/sign-out') {
      const token = req.headers.authorization?.replace(/^Session /, '') ?? ''
      sessions.delete(token)
      return send(res, 200, { data: { signedOut: true } })
    }

    if (method === 'GET' && url.pathname === '/api/v1/auth/session') {
      const token = req.headers.authorization?.replace(/^Session /, '') ?? ''
      const principal = sessions.get(token)
      if (!principal) return error(res, 401, 'OF_SESSION_REQUIRED', 'A session is required')
      return send(res, 200, { data: { principal, secondFactorRequired: false } })
    }

    if (method === 'GET' && url.pathname === '/api/v1/users') {
      if (!requireSession(req, res)) return
      return send(res, 200, { data: { users: [...users.values()].map(mapUser) } })
    }

    if (method === 'GET' && url.pathname === '/api/v1/teams') {
      if (!requireSession(req, res)) return
      return send(res, 200, { data: { teams: [{ teamId: 'team-1', name: 'Core' }] } })
    }

    if (method === 'GET' && url.pathname === '/api/v1/invites') {
      if (!requireSession(req, res)) return
      return send(res, 200, { data: { invites: [...invites.values()].map(mapInvite) } })
    }

    if (method === 'POST' && url.pathname === '/api/v1/invites') {
      if (!requireSession(req, res)) return
      const token = 'ofi_' + randomBytes(32).toString('hex')
      const invite: FakeInvite = {
        id: 'inv_' + randomBytes(12).toString('hex'),
        token,
        email: String(body.email),
        platformRole: body.platformRole === 'admin' ? 'admin' : 'member',
        teamId: typeof body.teamId === 'string' ? body.teamId : null,
        teamRole: body.teamRole === 'deployer' ? 'deployer' : body.teamId ? 'viewer' : null,
        createdBy: 'admin',
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7 * 24 * 3600_000).toISOString(),
        acceptedBy: null,
        acceptedAt: null,
        revokedAt: null,
      }
      invites.set(invite.id, invite)
      inviteTokens.set(token, invite)
      return send(res, 201, {
        data: {
          invite: mapInvite(invite),
          token,
          url: null,
          path: `/invite/${token}`,
          emailSent: false,
        },
      })
    }

    const inviteMatch = /^\/api\/v1\/invites\/(inv_[0-9a-f]{24})$/.exec(url.pathname)
    if (method === 'DELETE' && inviteMatch) {
      if (!requireSession(req, res)) return
      const invite = invites.get(inviteMatch[1]!)
      if (!invite) return error(res, 404, 'OF_INVITE_NOT_FOUND', 'Invitation not found')
      invite.revokedAt = new Date().toISOString()
      return send(res, 200, { data: { invite: mapInvite(invite) } })
    }

    if (method === 'POST' && url.pathname === '/api/v1/invites/inspect') {
      const invite = inviteTokens.get(String(body.token ?? ''))
      if (!invite || invite.acceptedAt || invite.revokedAt) {
        return error(
          res,
          404,
          'OF_INVITE_INVALID',
          'This invitation is invalid, used, revoked or expired'
        )
      }
      const existingUser = [...users.values()].some(
        (user) => user.email.toLowerCase() === invite.email.toLowerCase()
      )
      return send(res, 200, {
        data: {
          email: invite.email,
          platformRole: invite.platformRole,
          teamId: invite.teamId,
          teamName: invite.teamId ? 'Core' : null,
          teamRole: invite.teamRole,
          invitedBy: invite.createdBy,
          expiresAt: invite.expiresAt,
          existingUser,
        },
      })
    }

    if (method === 'POST' && url.pathname === '/api/v1/invites/accept') {
      const invite = inviteTokens.get(String(body.token ?? ''))
      if (!invite || invite.acceptedAt || invite.revokedAt) {
        return error(
          res,
          404,
          'OF_INVITE_INVALID',
          'This invitation is invalid, used, revoked or expired'
        )
      }
      const login = String(body.login ?? '')
      if (users.has(login)) return error(res, 409, 'OF_USER_EXISTS', 'Login already exists')
      if (String(body.password ?? '').length < 12) {
        return error(res, 400, 'OF_PASSWORD_WEAK', 'Use at least 12 characters')
      }
      const user: FakeUser = {
        login,
        email: invite.email,
        displayName: typeof body.displayName === 'string' ? body.displayName : null,
        role: invite.platformRole,
        password: String(body.password),
      }
      users.set(login, user)
      invite.acceptedBy = login
      invite.acceptedAt = new Date().toISOString()
      return send(res, 201, { data: { user: mapUser(user) } })
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/password-reset') {
      const email = String(body.email ?? '').toLowerCase()
      const user = [...users.values()].find((candidate) => candidate.email.toLowerCase() === email)
      if (user) {
        const token = 'ofr_' + randomBytes(32).toString('hex')
        resetTokens.set(token, {
          token,
          login: user.login,
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          usedAt: null,
        })
        lastResetToken = token
      }
      // The browser flow models an installation with mail delivery: the
      // token stands in for the one the email would carry. The no-mail copy
      // is covered in the sign-in page unit test; without mail the real
      // plane deliberately creates no self-service token at all.
      return send(res, 202, { data: { accepted: true, emailDelivery: true } })
    }

    const resetLinkMatch = /^\/api\/v1\/users\/([a-z][a-z0-9_-]{0,62})\/password-reset-link$/.exec(
      url.pathname
    )
    if (method === 'POST' && resetLinkMatch) {
      if (!requireSession(req, res)) return
      const user = users.get(resetLinkMatch[1]!)
      if (!user) return error(res, 404, 'OF_USER_NOT_FOUND', 'User not found')
      const token = 'ofr_' + randomBytes(32).toString('hex')
      const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString()
      resetTokens.set(token, { token, login: user.login, expiresAt, usedAt: null })
      return send(res, 201, {
        data: { login: user.login, token, url: null, path: `/reset-password/${token}`, expiresAt },
      })
    }

    if (method === 'POST' && url.pathname === '/api/v1/auth/password-reset/complete') {
      const reset = resetTokens.get(String(body.token ?? ''))
      if (!reset || reset.usedAt || new Date(reset.expiresAt).getTime() <= Date.now()) {
        return error(
          res,
          404,
          'OF_PASSWORD_RESET_INVALID',
          'This reset link is invalid, used or expired'
        )
      }
      const user = users.get(reset.login)
      if (!user)
        return error(
          res,
          404,
          'OF_PASSWORD_RESET_INVALID',
          'This reset link is invalid, used or expired'
        )
      if (String(body.password ?? '').length < 12) {
        return error(res, 400, 'OF_PASSWORD_WEAK', 'Use at least 12 characters')
      }
      user.password = String(body.password)
      reset.usedAt = new Date().toISOString()
      let sessionsRevoked = 0
      for (const [token, session] of sessions) {
        if (session.login === user.login) {
          sessions.delete(token)
          sessionsRevoked++
        }
      }
      return send(res, 200, { data: { login: user.login, sessionsRevoked } })
    }

    return error(res, 404, 'OF_NOT_FOUND', 'not found')
  })

  return {
    server,
    users,
    invites,
    resetTokens,
    get lastResetToken() {
      return lastResetToken
    },
  }
}

describe.skipIf(!run)('account-link browser e2e', () => {
  let plane: ReturnType<typeof startFakePlane>
  let consoleProc: ChildProcess
  let consolePort = 0
  let browser: Browser

  beforeAll(async () => {
    plane = startFakePlane()
    await new Promise<void>((resolve) => plane.server.listen(0, '127.0.0.1', resolve))
    const planePort = (plane.server.address() as { port: number }).port
    consoleProc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
      env: {
        ...process.env,
        PORT: '0',
        PLANE_URL: `http://127.0.0.1:${planePort}`,
        PLANE_ADMIN_TOKEN: 'account-links-plane-token',
        CONSOLE_AUTH_PASSWORD: ADMIN_PASSWORD,
      },
      stdio: 'pipe',
    })
    consolePort = await new Promise<number>((resolve, reject) => {
      let output = ''
      consoleProc.stdout?.on('data', (chunk) => {
        output += String(chunk)
        const match = output.match(/listening on :(\d+)/)
        if (match) resolve(Number(match[1]))
      })
      consoleProc.stderr?.on('data', (chunk) => {
        output += String(chunk)
      })
      consoleProc.once('exit', (code) =>
        reject(new Error(`console exited early: ${code}: ${output}`))
      )
      setTimeout(() => reject(new Error(`console did not start: ${output}`)), 8000)
    })
    browser = await chromium.launch()
  }, 30_000)

  afterAll(async () => {
    await browser?.close()
    if (consoleProc && consoleProc.exitCode === null) {
      const exited = new Promise<void>((resolve) => consoleProc.once('exit', () => resolve()))
      consoleProc.kill('SIGTERM')
      await exited
    }
    await new Promise<void>((resolve) => plane?.server.close(() => resolve()))
  })

  it('runs invite creation, acceptance, sign-in, reset request, completion and sign-in in a browser', async () => {
    const context = await browser.newContext()
    const page = await context.newPage()
    const origin = `http://127.0.0.1:${consolePort}`

    // An administrator signs in and creates the invite through the users page.
    await page.goto(`${origin}/sign-in`)
    await page.locator('input[name="login"]').fill('admin')
    await page.locator('input[name="password"]').fill(ADMIN_PASSWORD)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(`${origin}/`)

    await page.goto(`${origin}/users`)
    await page.locator('[data-test="create-invite"]').click()
    await page.locator('.dlg input[type="email"]').fill('invitee@example.com')
    await page.locator('.dlg button[type="submit"]').click()
    const inviteUrl = await page
      .locator('[data-test="one-time-link"] input.users-link-input')
      .inputValue()
    expect(inviteUrl).toContain(`${origin}/invite/ofi_`)
    expect(plane.invites.size).toBe(1)

    // The invite URL needs no existing session. Accepting it creates the
    // user, then the console signs that user in and lands in the workspace.
    await context.clearCookies()
    await page.goto(inviteUrl)
    await page.getByText('invitee@example.com').first().waitFor()
    await page.locator('input[name="login"]').fill('invitee')
    await page.locator('input[name="display-name"]').fill('Invited User')
    await page.locator('input[name="new-password"]').fill(MEMBER_PASSWORD)
    await page.locator('input[name="confirm-password"]').fill(MEMBER_PASSWORD)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(`${origin}/workspace`)
    expect(plane.users.get('invitee')?.password).toBe(MEMBER_PASSWORD)

    // The single-use invite is spent.
    await page.goto(inviteUrl)
    await page.getByText('This invitation is no longer valid').waitFor()

    // The sign-in page's forgot-password flow never reveals whether the
    // address exists, but the plane records the reset it would email.
    await context.clearCookies()
    await page.goto(`${origin}/sign-in`)
    await page.locator('[data-test="forgot-password"]').click()
    await page.locator('input[name="reset-email"]').fill('invitee@example.com')
    await page.locator('.signin-reset-form button[type="submit"]').click()
    await page.getByText('a reset link is on its way').waitFor()
    expect(plane.lastResetToken).toMatch(/^ofr_[0-9a-f]{64}$/)

    await page.goto(`${origin}/reset-password/${plane.lastResetToken}`)
    await page.locator('input[name="new-password"]').fill(RESET_PASSWORD)
    await page.locator('input[name="confirm-password"]').fill(RESET_PASSWORD)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(`${origin}/sign-in?passwordReset=1`)
    await page.getByText('Your password was changed').waitFor()

    await page.locator('input[name="login"]').fill('invitee')
    await page.locator('input[name="password"]').fill(RESET_PASSWORD)
    await page.locator('button[type="submit"]').click()
    await page.waitForURL(`${origin}/workspace`)

    await context.close()
  }, 45_000)
})
