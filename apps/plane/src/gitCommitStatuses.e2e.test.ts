/**
 * Durable commit-status outbox semantics against a real Postgres database:
 * coalescing, claim/backoff/redelivery, the three providers and the detail
 * summary. No forge is called here; the trusted runner is represented by the
 * claim/result protocol itself.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createSecretsCipher } from './secretsCipher.js'
import { GIT_DEPLOYMENT_STATUSES, type GitDeploymentStatus } from './gitDeployments.js'
import {
  GIT_APP_PREVIEW_CONTEXT,
  claimNextGitCommitStatusDelivery,
  deploymentCommitStatus,
  enqueueDeploymentCommitStatus,
  enqueueGitCommitStatus,
  finishGitCommitStatusDelivery,
  mapGitCommitStatus,
  summarizeGitCommitStatuses,
  sweepGitCommitStatusOutbox,
} from './gitCommitStatuses.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const CIPHER_KEY = 'commit-status-outbox-e2e-key-0123456789abcdef'

const sha = () => randomBytes(20).toString('hex')

maybe('commit status outbox', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    await pool.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, private_key_secret_ref, webhook_secret_ref)
       values ('424242','123456','status-outbox-test','Organization','env-file:GITHUB_APP_PRIVATE_KEY_FILE','env-file:GITHUB_WEBHOOK_SECRET_FILE')
       on conflict (installation_id) do nothing`
    )
  })

  afterAll(async () => {
    if (pool) await pool.end()
  })

  beforeEach(async () => {
    await pool.query('delete from plane_git_commit_statuses')
    await pool.query("delete from plane_git_connections where display_name like 'xrt-status%'")
  })

  async function deliveryRow(external: string) {
    const { rows } = await pool.query(
      'select * from plane_git_commit_statuses where external_id=$1',
      [external]
    )
    return rows[0] as Record<string, unknown> | undefined
  }

  const input = (overrides: Record<string, unknown> = {}) => ({
    provider: 'github',
    repoOwner: 'acme',
    repoName: 'site',
    commitSha: sha(),
    context: 'openflare/git-deploy',
    state: 'pending' as const,
    description: 'deployment queued',
    targetUrl: null,
    installationId: '424242',
    ...overrides,
  })

  const timestampMs = (value: unknown): number =>
    value instanceof Date ? value.getTime() : new Date(String(value)).getTime()

  it('coalesces an unchanged payload and resets delivery only for a new payload', async () => {
    const status = input()
    await enqueueGitCommitStatus(pool, status)
    const [inserted] = (await pool.query('select external_id from plane_git_commit_statuses')).rows
    const first = await deliveryRow(inserted.external_id)
    expect(first).toMatchObject({ status: 'pending', attempts: 0, state: 'pending' })

    await enqueueGitCommitStatus(pool, status)
    const unchanged = await pool.query('select count(*)::int as n from plane_git_commit_statuses')
    expect(unchanged.rows[0].n).toBe(1)
    expect(
      (await pool.query('select attempts, status from plane_git_commit_statuses')).rows[0]
    ).toEqual({ attempts: 0, status: 'pending' })

    const delivered = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(delivered).not.toBeNull()
    // The runner mints the GitHub status token from the delivery's installation.
    expect(delivered?.installationId).toBe('424242')
    await finishGitCommitStatusDelivery(pool, delivered!.statusId, 'runner-a', {
      delivered: true,
    })
    const afterDelivery = await pool.query(
      'select status, delivered_digest, payload_digest, attempts from plane_git_commit_statuses'
    )
    expect(afterDelivery.rows[0].status).toBe('delivered')
    expect(afterDelivery.rows[0].delivered_digest).toBe(afterDelivery.rows[0].payload_digest)

    // A reconciler pass with the same payload must not re-open delivery.
    await enqueueGitCommitStatus(pool, status)
    expect(
      (await pool.query('select status, attempts from plane_git_commit_statuses')).rows[0]
    ).toEqual({ status: 'delivered', attempts: 1 })

    // A real state change becomes a new pending payload.
    await enqueueGitCommitStatus(pool, {
      ...status,
      state: 'success',
      description: 'deployment succeeded',
    })
    const changed = await pool.query(
      'select status, attempts, state, delivered_digest from plane_git_commit_statuses'
    )
    expect(changed.rows[0]).toMatchObject({ status: 'pending', attempts: 0, state: 'success' })
    expect(changed.rows[0].delivered_digest).toBe(afterDelivery.rows[0].delivered_digest)
  })

  it('restarts the delivery deadline when a new payload replaces a terminal row', async () => {
    const status = input()
    await enqueueGitCommitStatus(pool, status)
    const delivered = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    await finishGitCommitStatusDelivery(pool, delivered!.statusId, 'runner-a', {
      delivered: true,
    })

    // Simulate a status first delivered more than one deadline ago. The row's
    // original creation time stays diagnostic evidence; it must not measure
    // the replacement payload's delivery window.
    await pool.query(
      `update plane_git_commit_statuses
          set created_at = now() - interval '25 hours',
              delivered_at = now() - interval '25 hours',
              updated_at = now() - interval '25 hours',
              pending_since = now() - interval '25 hours'
        where status_id=$1`,
      [delivered!.statusId]
    )
    const beforeReplacement = await deliveryRow(delivered!.externalId)

    await enqueueGitCommitStatus(pool, {
      ...status,
      state: 'success',
      description: 'deployment succeeded',
    })
    const replacement = await deliveryRow(delivered!.externalId)
    expect(replacement).toMatchObject({ status: 'pending', attempts: 0, state: 'success' })
    expect(timestampMs(replacement!.created_at)).toBe(timestampMs(beforeReplacement!.created_at))
    const recent = await pool.query(
      `select pending_since > now() - interval '1 minute' as recent
         from plane_git_commit_statuses where status_id=$1`,
      [delivered!.statusId]
    )
    expect(recent.rows[0].recent).toBe(true)

    expect(await sweepGitCommitStatusOutbox(pool)).toEqual({
      reclaimed: 0,
      expired: 0,
      pruned: 0,
    })
    expect(
      (
        await pool.query('select status from plane_git_commit_statuses where status_id=$1', [
          delivered!.statusId,
        ])
      ).rows[0].status
    ).toBe('pending')
  })

  it('does not extend the delivery deadline for an unchanged overdue payload', async () => {
    const status = input()
    await enqueueGitCommitStatus(pool, status)
    await pool.query(
      `update plane_git_commit_statuses
          set created_at = now() - interval '25 hours',
              updated_at = now() - interval '25 hours',
              pending_since = now() - interval '25 hours'`
    )
    const aged = (
      await pool.query('select created_at, pending_since from plane_git_commit_statuses')
    ).rows[0]

    await enqueueGitCommitStatus(pool, status)
    const unchanged = (
      await pool.query('select created_at, pending_since from plane_git_commit_statuses')
    ).rows[0]
    expect(timestampMs(unchanged.pending_since)).toBe(timestampMs(aged.pending_since))
    expect(timestampMs(unchanged.created_at)).toBe(timestampMs(aged.created_at))

    expect(await sweepGitCommitStatusOutbox(pool)).toEqual({
      reclaimed: 0,
      expired: 1,
      pruned: 0,
    })
    expect(
      (await pool.query('select status, attempts, last_error from plane_git_commit_statuses'))
        .rows[0]
    ).toMatchObject({
      status: 'failed',
      attempts: 0,
      last_error: 'expired: not delivered within 24h',
    })
  })

  it('expires an overdue payload after retries without extending its deadline', async () => {
    const status = input()
    await enqueueGitCommitStatus(pool, status)
    const initial = (await pool.query('select pending_since from plane_git_commit_statuses'))
      .rows[0]

    const first = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(first?.attempts).toBe(1)
    await finishGitCommitStatusDelivery(pool, first!.statusId, 'runner-a', {
      delivered: false,
      error: 'forge returned HTTP 503',
      statusCode: 503,
    })
    const afterFirst = (
      await pool.query('select pending_since from plane_git_commit_statuses where status_id=$1', [
        first!.statusId,
      ])
    ).rows[0]
    expect(timestampMs(afterFirst.pending_since)).toBe(timestampMs(initial.pending_since))

    await pool.query(
      'update plane_git_commit_statuses set next_attempt_at=now() where status_id=$1',
      [first!.statusId]
    )
    const second = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(second?.attempts).toBe(2)
    await finishGitCommitStatusDelivery(pool, second!.statusId, 'runner-a', {
      delivered: false,
      error: 'forge returned HTTP 503',
      statusCode: 503,
    })
    const afterSecond = (
      await pool.query('select pending_since from plane_git_commit_statuses where status_id=$1', [
        first!.statusId,
      ])
    ).rows[0]
    expect(timestampMs(afterSecond.pending_since)).toBe(timestampMs(initial.pending_since))

    // Simulate time passing beyond the real deadline. The retries above must
    // not have moved the window, so the sweeper fails the row even though its
    // next backoff attempt is still in the future.
    await pool.query(
      `update plane_git_commit_statuses
          set pending_since = now() - interval '24 hours 1 minute'
        where status_id=$1`,
      [first!.statusId]
    )
    expect(await sweepGitCommitStatusOutbox(pool)).toEqual({
      reclaimed: 0,
      expired: 1,
      pruned: 0,
    })
    const expired = (
      await pool.query(
        'select status, attempts, last_error from plane_git_commit_statuses where status_id=$1',
        [first!.statusId]
      )
    ).rows[0]
    expect(expired).toMatchObject({ status: 'failed', attempts: 2 })
    expect(expired.last_error).toContain('expired: not delivered within 24h')
    expect(expired.last_error).toContain('forge returned HTTP 503')
  })

  it('delivers one app preview pending state and one terminal state per commit', async () => {
    const commit = sha()
    const pending = input({
      commitSha: commit,
      context: GIT_APP_PREVIEW_CONTEXT,
      state: 'pending',
      description: 'image build queued',
      targetUrl: 'https://console.example.test/apps/web',
    })
    await enqueueGitCommitStatus(pool, pending)
    await enqueueGitCommitStatus(pool, pending)
    expect(
      (await pool.query('select count(*)::int as n from plane_git_commit_statuses')).rows[0]
    ).toEqual({ n: 1 })

    const first = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(first).toMatchObject({
      context: 'openflare/app-preview',
      state: 'pending',
      targetUrl: 'https://console.example.test/apps/web',
    })
    expect(
      await finishGitCommitStatusDelivery(pool, first!.statusId, 'runner-a', { delivered: true })
    ).toBe('delivered')
    const deliveredPending = await deliveryRow(first!.externalId)

    const success = input({
      ...pending,
      state: 'success',
      description: 'app preview deployed',
      targetUrl: 'https://pr-42--web.preview.test/',
    })
    await enqueueGitCommitStatus(pool, success)
    const queuedSuccess = await deliveryRow(first!.externalId)
    expect(queuedSuccess).toMatchObject({
      status: 'pending',
      attempts: 0,
      state: 'success',
      target_url: 'https://pr-42--web.preview.test/',
    })
    expect(queuedSuccess!.delivered_digest).toBe(deliveredPending!.payload_digest)
    const second = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(second?.statusId).toBe(first!.statusId)
    expect(
      await finishGitCommitStatusDelivery(pool, second!.statusId, 'runner-a', { delivered: true })
    ).toBe('delivered')

    // A repeated success is the same payload: no new attempt and no new row.
    await enqueueGitCommitStatus(pool, success)
    expect(
      (await pool.query('select status, attempts, state from plane_git_commit_statuses')).rows[0]
    ).toEqual({ status: 'delivered', attempts: 1, state: 'success' })

    // A failed build for another commit transitions the same way to failure.
    const failedCommit = sha()
    await enqueueGitCommitStatus(pool, {
      ...pending,
      commitSha: failedCommit,
    })
    const failedPending = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    await finishGitCommitStatusDelivery(pool, failedPending!.statusId, 'runner-a', {
      delivered: true,
    })
    await enqueueGitCommitStatus(pool, {
      ...success,
      commitSha: failedCommit,
      state: 'failure',
      description: 'app preview build failed: BUILD_FAILED',
      targetUrl: 'https://console.example.test/apps/web',
    })
    const failed = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(failed).toMatchObject({
      context: 'openflare/app-preview',
      state: 'failure',
      description: 'app preview build failed: BUILD_FAILED',
      targetUrl: 'https://console.example.test/apps/web',
    })
    expect(
      await finishGitCommitStatusDelivery(pool, failed!.statusId, 'runner-a', { delivered: true })
    ).toBe('delivered')
  })

  it('creates one outbox row for every deployment state', async () => {
    for (const status of GIT_DEPLOYMENT_STATUSES) {
      await enqueueDeploymentCommitStatus(pool, {
        deployment_id: null,
        provider: 'github',
        repo_owner: 'acme',
        repo_name: 'site',
        commit_sha: sha(),
        ref: 'refs/heads/main',
        worker_name: 'site',
        status,
        error_code: status === 'FAILED' ? 'BUILD_FAILED' : null,
        metadata: {},
        installation_id: null,
        connection_id: null,
        team_id: null,
      })
    }
    const { rows } = await pool.query(
      'select state, description from plane_git_commit_statuses order by description'
    )
    expect(rows).toHaveLength(GIT_DEPLOYMENT_STATUSES.length)
    const expected = GIT_DEPLOYMENT_STATUSES.map(
      (status: GitDeploymentStatus) =>
        deploymentCommitStatus(status, status === 'FAILED' ? 'BUILD_FAILED' : null).state
    )
    expect(rows.map((row) => row.state).sort()).toEqual(expected.sort())
  })

  it('delivers after a provider outage: failed attempts back off and retry', async () => {
    await enqueueGitCommitStatus(
      pool,
      input({ state: 'success', description: 'deployment succeeded' })
    )
    const first = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(first?.attempts).toBe(1)
    expect(
      await finishGitCommitStatusDelivery(pool, first!.statusId, 'runner-a', {
        delivered: false,
        error: 'forge returned HTTP 503',
        statusCode: 503,
      })
    ).toBe('pending')

    const retry = await deliveryRow(first!.externalId)
    expect(retry).toMatchObject({ status: 'pending', attempts: 1, last_status_code: 503 })
    expect(String(retry?.last_error)).toContain('503')
    expect(new Date(String(retry?.next_attempt_at)).getTime()).toBeGreaterThan(Date.now() - 1000)

    // Recovery: the due time arrives and the next claim succeeds.
    await pool.query(
      'update plane_git_commit_statuses set next_attempt_at=now() where status_id=$1',
      [first!.statusId]
    )
    const second = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(second?.statusId).toBe(first!.statusId)
    expect(second?.attempts).toBe(2)
    expect(
      await finishGitCommitStatusDelivery(pool, second!.statusId, 'runner-a', {
        delivered: true,
        statusCode: 201,
      })
    ).toBe('delivered')
    expect(
      (await pool.query('select status, delivered_at from plane_git_commit_statuses')).rows[0]
    ).toMatchObject({ status: 'delivered' })
  })

  it('delivers GitHub, GitLab and Gitea rows with the credential source each needs', async () => {
    const cipher = createSecretsCipher(CIPHER_KEY)
    const connections = [
      { id: `gc${randomBytes(12).toString('hex')}`, provider: 'gitlab', name: 'xrt-status-gitlab' },
      { id: `gc${randomBytes(12).toString('hex')}`, provider: 'gitea', name: 'xrt-status-gitea' },
    ]
    for (const connection of connections) {
      await pool.query(
        `insert into plane_git_connections
           (connection_id, provider, display_name, base_url, access_token, webhook_secret)
         values ($1,$2,$3,$4,$5,$6)`,
        [
          connection.id,
          connection.provider,
          connection.name,
          'https://git.example.test',
          cipher.encrypt(
            'forge-token-0123456789abcdef',
            secretContexts.gitConnectionAccessToken(connection.id)
          ),
          cipher.encrypt(
            'webhook-secret-0123456789abcdef',
            secretContexts.gitConnectionWebhookSecret(connection.id)
          ),
        ]
      )
    }
    await enqueueGitCommitStatus(pool, input())
    await enqueueGitCommitStatus(
      pool,
      input({
        provider: 'gitlab',
        connectionId: connections[0]!.id,
        commitSha: sha(),
      })
    )
    await enqueueGitCommitStatus(
      pool,
      input({
        provider: 'gitea',
        connectionId: connections[1]!.id,
        commitSha: sha(),
      })
    )

    // A GitHub-only runner cannot take forge rows.
    const githubOnly = await claimNextGitCommitStatusDelivery(pool, 'github-runner', ['github'], {
      connectionCipher: cipher,
    })
    expect(githubOnly?.provider).toBe('github')

    const seen: string[] = []
    for (let index = 0; index < 3; index += 1) {
      const delivery = await claimNextGitCommitStatusDelivery(
        pool,
        'forge-runner',
        ['gitlab', 'gitea'],
        { connectionCipher: cipher }
      )
      if (!delivery) break
      seen.push(delivery.provider)
      if (delivery.provider === 'github') expect(delivery.connection).toBeUndefined()
      else {
        expect(delivery.connection?.baseUrl).toBe('https://git.example.test')
        expect(delivery.connection?.token).toBe('forge-token-0123456789abcdef')
      }
      await finishGitCommitStatusDelivery(pool, delivery.statusId, 'forge-runner', {
        delivered: true,
      })
    }
    expect(seen.sort()).toEqual(['gitea', 'gitlab'])
  })

  it('reclaims a lapsed send and prunes nothing before the retention window', async () => {
    await enqueueGitCommitStatus(pool, input())
    const queued = (await pool.query('select pending_since from plane_git_commit_statuses')).rows[0]
    const claimed = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    expect(claimed).not.toBeNull()
    await pool.query(
      "update plane_git_commit_statuses set lease_expires_at=now() - interval '1 second'"
    )
    expect(await sweepGitCommitStatusOutbox(pool)).toEqual({
      reclaimed: 1,
      expired: 0,
      pruned: 0,
    })
    const row = await pool.query('select status, pending_since from plane_git_commit_statuses')
    expect(row.rows[0].status).toBe('pending')
    expect(timestampMs(row.rows[0].pending_since)).toBe(timestampMs(queued.pending_since))
  })

  it('surfaces delivery state and a count summary for the deployment detail view', async () => {
    await enqueueGitCommitStatus(pool, input())
    const claimed = await claimNextGitCommitStatusDelivery(pool, 'runner-a')
    await finishGitCommitStatusDelivery(pool, claimed!.statusId, 'runner-a', {
      delivered: false,
      error: 'forge unavailable',
      permanent: true,
    })
    const { rows } = await pool.query('select * from plane_git_commit_statuses')
    const mapped = rows.map(mapGitCommitStatus)
    expect(mapped[0]).toMatchObject({
      state: 'pending',
      status: 'failed',
      lastError: 'forge unavailable',
    })
    expect(summarizeGitCommitStatuses(mapped)).toEqual({
      total: 1,
      pending: 0,
      sending: 0,
      delivered: 0,
      failed: 1,
    })
    expect(mapped[0]!.statusId).toMatch(/^cs[a-z0-9]{24}$/)
  })
})
