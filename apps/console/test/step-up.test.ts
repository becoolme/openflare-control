import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseStepUpChallenge,
  requestStepUp,
  useStepUp,
  type StepUpChallenge,
} from '~/composables/useStepUp'

const fetchMock = vi.fn()
vi.stubGlobal('$fetch', fetchMock)

const { attachmentFileName, consoleApi, stepUpDownload, stepUpFetch } =
  await import('~/composables/useConsoleApi')

const tick = () => new Promise((r) => setTimeout(r, 0))

function challenge(over: Partial<StepUpChallenge> = {}): StepUpChallenge {
  return {
    action: 'workers.delete',
    label: 'Delete a worker',
    methods: ['totp', 'recovery'],
    mode: 'grace',
    resource: '/api/v1/cells/c1/teams/t1/workers/app',
    message: "Confirm it's you to delete a worker",
    ...over,
  }
}

const stepUpError = (over: Record<string, unknown> = {}) => ({
  statusCode: 403,
  data: {
    data: null,
    error: {
      code: 'OF_STEP_UP_REQUIRED',
      message: "Confirm it's you to delete a worker",
      action: 'workers.delete',
      label: 'Delete a worker',
      methods: ['passkey', 'totp', 'recovery'],
      mode: 'grace',
      resource: '/api/v1/cells/c1/teams/t1/workers/app',
      ...over,
    },
  },
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('parseStepUpChallenge', () => {
  it('reads the challenge fields and drops unknown methods', () => {
    expect(
      parseStepUpChallenge({
        code: 'OF_STEP_UP_REQUIRED',
        message: 'm',
        action: 'audit.read',
        label: 'Read or export the audit log',
        methods: ['passkey', 'sms', 'recovery'],
        mode: 'always',
        resource: '/api/v1/audit-events',
      })
    ).toEqual({
      action: 'audit.read',
      label: 'Read or export the audit log',
      methods: ['passkey', 'recovery'],
      mode: 'always',
      resource: '/api/v1/audit-events',
      message: 'm',
    })
  })

  it('ignores other errors and malformed challenges', () => {
    expect(parseStepUpChallenge(null)).toBeNull()
    expect(parseStepUpChallenge({ code: 'OF_FORBIDDEN', action: 'a.b', resource: '/x' })).toBeNull()
    expect(parseStepUpChallenge({ code: 'OF_STEP_UP_REQUIRED', resource: '/x' })).toBeNull()
  })
})

describe('step-up queue', () => {
  it('confirms one challenge at a time and lets waiting grace challenges through', async () => {
    const { current, waiting, confirm } = useStepUp()
    const first = requestStepUp(challenge())
    const always = requestStepUp(challenge({ action: 'audit.read', mode: 'always' }))
    const grace = requestStepUp(challenge({ action: 'teams.delete' }))
    expect(current.value?.action).toBe('workers.delete')
    expect(waiting.value).toBe(2)
    confirm({})
    await expect(first).resolves.toEqual({})
    // The grace challenge is settled by the same confirmation.
    await expect(grace).resolves.toEqual({})
    expect(current.value?.action).toBe('audit.read')
    confirm({ stepUpToken: 'ofsu_x' })
    await expect(always).resolves.toEqual({ stepUpToken: 'ofsu_x' })
    expect(current.value).toBeNull()
  })

  it('cancelling settles only the current challenge, with null', async () => {
    const { current, cancel, confirm } = useStepUp()
    const first = requestStepUp(challenge())
    const second = requestStepUp(challenge({ action: 'teams.delete' }))
    cancel()
    await expect(first).resolves.toBeNull()
    expect(current.value?.action).toBe('teams.delete')
    confirm({})
    await expect(second).resolves.toEqual({})
  })
})

describe('consoleApi step-up interceptor', () => {
  const assign = vi.fn()
  beforeEach(() => {
    fetchMock.mockReset()
    assign.mockReset()
    vi.stubGlobal('location', { pathname: '/workers', search: '', hash: '', assign })
  })

  it('asks for a confirmation and retries once', async () => {
    fetchMock.mockRejectedValueOnce(stepUpError()).mockResolvedValueOnce({ data: { ok: true } })
    const { current, confirm } = useStepUp()
    const pending = consoleApi('/api/v1/cells/c1/teams/t1/workers/app', { method: 'DELETE' })
    await tick()
    expect(current.value).toMatchObject({
      action: 'workers.delete',
      label: 'Delete a worker',
      methods: ['passkey', 'totp', 'recovery'],
    })
    confirm({})
    await expect(pending).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const retried = fetchMock.mock.calls[1]![1] as { method: string; headers: Headers }
    expect(retried.method).toBe('DELETE')
    expect(retried.headers.get('x-openflare-console-request')).toBe('1')
    expect(retried.headers.get('x-openflare-step-up')).toBeNull()
  })

  it('sends the single-use token with the retry of an always action', async () => {
    fetchMock
      .mockRejectedValueOnce(stepUpError({ mode: 'always' }))
      .mockResolvedValueOnce({ data: { ok: true } })
    const { confirm } = useStepUp()
    const pending = consoleApi('/api/v1/x', { method: 'POST', headers: { 'x-test': 'kept' } })
    await tick()
    confirm({ stepUpToken: 'ofsu_' + 'a'.repeat(64) })
    await pending
    const headers = fetchMock.mock.calls[1]![1].headers as Headers
    expect(headers.get('x-openflare-step-up')).toBe('ofsu_' + 'a'.repeat(64))
    expect(headers.get('x-test')).toBe('kept')
  })

  it('rejects with a visible error when the operator cancels', async () => {
    fetchMock.mockRejectedValueOnce(stepUpError())
    const { cancel } = useStepUp()
    const pending = consoleApi('/api/v1/x', { method: 'DELETE' })
    await tick()
    cancel()
    await expect(pending).rejects.toMatchObject({
      status: 403,
      code: 'OF_STEP_UP_CANCELLED',
      message: 'Not confirmed: Delete a worker was cancelled.',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not ask twice: a second challenge on the retry is thrown', async () => {
    fetchMock.mockRejectedValue(stepUpError())
    const { confirm, current } = useStepUp()
    const pending = consoleApi('/api/v1/x', { method: 'DELETE' })
    await tick()
    confirm({})
    await expect(pending).rejects.toMatchObject({ status: 403, code: 'OF_STEP_UP_REQUIRED' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(current.value).toBeNull()
  })

  it('throws a challenge this credential cannot answer without a dialog', async () => {
    fetchMock.mockRejectedValueOnce(stepUpError({ methods: [] }))
    const { current } = useStepUp()
    await expect(consoleApi('/api/v1/x', { method: 'DELETE' })).rejects.toMatchObject({
      status: 403,
      code: 'OF_STEP_UP_REQUIRED',
    })
    expect(current.value).toBeNull()
  })

  it('sends a session that must enroll a factor to the security settings', async () => {
    fetchMock.mockRejectedValue({
      statusCode: 403,
      data: { error: { code: 'OF_ENROLLMENT_REQUIRED', message: 'set up a second factor' } },
    })
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({
      code: 'OF_ENROLLMENT_REQUIRED',
    })
    expect(assign).toHaveBeenCalledWith('/settings?tab=account#security')

    vi.stubGlobal('location', { pathname: '/settings', search: '', hash: '', assign })
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 403 })
    expect(assign).toHaveBeenCalledTimes(1)

    // Another settings tab no longer contains the enrollment form, so the
    // redirect must still fire there even though the path is already /settings.
    vi.stubGlobal('location', { pathname: '/settings', search: '?tab=platform', hash: '', assign })
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 403 })
    expect(assign).toHaveBeenCalledTimes(2)
    expect(assign).toHaveBeenLastCalledWith('/settings?tab=account#security')

    vi.stubGlobal('location', { pathname: '/settings', search: '?tab=account', hash: '', assign })
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 403 })
    expect(assign).toHaveBeenCalledTimes(2)

    vi.stubGlobal('location', { pathname: '/settings', search: '', hash: '#security', assign })
    await expect(consoleApi('/api/v1/cells')).rejects.toMatchObject({ status: 403 })
    expect(assign).toHaveBeenCalledTimes(2)
  })
})

describe('stepUpFetch (raw upload bodies)', () => {
  const rawFetch = vi.fn()
  const challengeResponse = () =>
    new Response(JSON.stringify(stepUpError({ mode: 'always' }).data), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  beforeEach(() => {
    rawFetch.mockReset()
    vi.stubGlobal('fetch', rawFetch)
  })

  it('confirms and sends the same body again with the token', async () => {
    rawFetch.mockResolvedValueOnce(challengeResponse()).mockResolvedValueOnce(new Response('{}'))
    const { confirm } = useStepUp()
    const body = new Uint8Array([1, 2, 3])
    const pending = stepUpFetch('/api/v1/up', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body,
    })
    await tick()
    confirm({ stepUpToken: 'ofsu_' + 'b'.repeat(64) })
    expect((await pending).status).toBe(200)
    const retried = rawFetch.mock.calls[1]![1] as RequestInit & { headers: Headers }
    expect(retried.body).toBe(body)
    expect(retried.headers.get('x-openflare-step-up')).toBe('ofsu_' + 'b'.repeat(64))
    expect(retried.headers.get('content-type')).toBe('application/octet-stream')
  })

  it('rejects when cancelled and passes other answers through', async () => {
    rawFetch.mockResolvedValueOnce(challengeResponse())
    const { cancel } = useStepUp()
    const pending = stepUpFetch('/api/v1/up', { method: 'POST', body: 'x' })
    await tick()
    cancel()
    await expect(pending).rejects.toMatchObject({ code: 'OF_STEP_UP_CANCELLED' })
    rawFetch.mockResolvedValueOnce(new Response('denied', { status: 403 }))
    expect((await stepUpFetch('/api/v1/up', { method: 'POST' })).status).toBe(403)
    expect(rawFetch).toHaveBeenCalledTimes(2)
  })
})

describe('stepUpDownload (protected file reads)', () => {
  const rawFetch = vi.fn()
  const challengeResponse = () =>
    new Response(JSON.stringify(stepUpError({ mode: 'always' }).data), {
      status: 403,
      headers: { 'content-type': 'application/json' },
    })
  const saved: { name: string; href: string }[] = []
  beforeEach(() => {
    rawFetch.mockReset()
    saved.length = 0
    vi.stubGlobal('fetch', rawFetch)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      saved.push({ name: this.download, href: this.href })
    })
  })

  it('confirms, sends the token and saves under the plane file name', async () => {
    rawFetch.mockResolvedValueOnce(challengeResponse()).mockResolvedValueOnce(
      new Response('id,action\n', {
        headers: { 'content-disposition': 'attachment; filename="audit-events-1.csv"' },
      })
    )
    const { confirm } = useStepUp()
    const pending = stepUpDownload('/api/v1/audit-events?format=csv', 'audit-events.csv')
    await tick()
    confirm({ stepUpToken: 'ofsu_' + 'c'.repeat(64) })
    await pending
    const retried = rawFetch.mock.calls[1]![1] as RequestInit & { headers: Headers }
    expect(retried.headers.get('x-openflare-step-up')).toBe('ofsu_' + 'c'.repeat(64))
    expect(saved).toEqual([{ name: 'audit-events-1.csv', href: 'blob:test' }])
  })

  it('never saves an error body as the file', async () => {
    rawFetch.mockResolvedValueOnce(challengeResponse())
    const { cancel } = useStepUp()
    const pending = stepUpDownload('/api/v1/backups/b1/download', 'b1.tar.gz')
    await tick()
    cancel()
    await expect(pending).rejects.toMatchObject({ code: 'OF_STEP_UP_CANCELLED' })
    rawFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'OF_BACKUP_FILE_MISSING', message: 'gone' } }), {
        status: 409,
      })
    )
    await expect(stepUpDownload('/api/v1/backups/b1/download', 'b1.tar.gz')).rejects.toMatchObject({
      status: 409,
      code: 'OF_BACKUP_FILE_MISSING',
      message: 'gone',
    })
    expect(saved).toEqual([])
  })

  it('reads attachment names and falls back on unsafe ones', () => {
    expect(attachmentFileName('attachment; filename="a.csv"')).toBe('a.csv')
    expect(attachmentFileName('attachment; filename=b.json')).toBe('b.json')
    expect(attachmentFileName('attachment; filename="../x"')).toBeNull()
    expect(attachmentFileName(null)).toBeNull()
  })
})
