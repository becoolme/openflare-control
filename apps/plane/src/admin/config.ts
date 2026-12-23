import { configureCloudflareDns } from './cloudflareDns.js'
import { randomBytes } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { auditHint } from '../audit.js'
import { assertNotSystemWorker } from './workerGuards.js'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import {
  OF_MAX_WORKER_ENV_ENTRIES,
  OF_MAX_WORKER_ENV_VALUE_BYTES,
  OfControlError,
} from 'openflare-control'
import {
  type AdminDeps,
  claimHostname,
  defaultHostnameFor,
  hostname,
  key,
  normalizeHostname,
  parse,
  readJson,
  rows,
  validateCustomHostname,
  workerId,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { runPlaneCellClientTransaction } from '../store.js'
import {
  assertHostnameWritesSafe,
  assertReleaseCooldownClear,
  hostnameSquattableByOthers,
  issueHostnameChallenge,
  hostnamePreemptionChallenges,
  preemptHostnameClaim,
} from '../hostnames.js'
import { runManualTlsCheck } from '../tlsVerification.js'
import { domainConnectOffer } from '../domainConnect.js'
import {
  lockWorkerEnvBeforeCell,
  mutateCellAndPublish,
  publishCellInTransaction,
} from '../publish.js'
import { bumpWorkerVarsRevision } from '../workerVarsRevision.js'
import { sqlFragment } from '../sqlFragment.js'

const workerEnvValue = z.string().superRefine((value, ctx) => {
  // Postgres `text` cannot store NUL; without this check the value passes
  // validation and fails as a 500 at insert instead of a field-level 400.
  if (value.includes('\u0000')) {
    ctx.addIssue({ code: 'custom', message: 'NUL characters are not allowed' })
  }
  if (Buffer.byteLength(value, 'utf8') > OF_MAX_WORKER_ENV_VALUE_BYTES) {
    ctx.addIssue({
      code: 'custom',
      message: `value exceeds ${OF_MAX_WORKER_ENV_VALUE_BYTES} UTF-8 bytes`,
    })
  }
})

export const workerEnvValueInput = z.object({ value: workerEnvValue }).strict()

/**
 * Batch form of the single-key var/secret writes: every entry is validated
 * and applied in the same transaction as one publication, so bulk import is
 * all-or-nothing instead of one revision (and cell apply) per key. The entry
 * cap matches the worker environment budget: a batch can never legitimately
 * carry more distinct names than the budget allows in total.
 */
export const workerEnvBatchInput = z
  .object({
    entries: z
      .array(z.object({ key, value: workerEnvValue }).strict())
      .min(1)
      .max(OF_MAX_WORKER_ENV_ENTRIES),
  })
  .strict()
  .superRefine((body, ctx) => {
    const seen = new Set<string>()
    body.entries.forEach((entry, index) => {
      if (seen.has(entry.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['entries', index, 'key'],
          message: `duplicate key ${entry.key}`,
        })
      }
      seen.add(entry.key)
    })
  })
export const addHostnameInput = z.object({ hostname }).strict()
export const defaultHostnameInput = z.object({ hostname, enabled: z.boolean() }).strict()

/** Render inputs are a per-cell fanout of every worker environment. Individual
 * request bodies are already byte-capped, but without a per-worker cardinality
 * cap thousands of small keys would still amplify database reads and cell
 * memory. Count text vars, secrets, and the active version's JSON vars in the
 * same namespace, matching the Cloudflare Workers env budget. */
async function assertWorkerEnvBudget(client: PoolClient, worker: string): Promise<void> {
  const [row] = (
    await client.query(
      `select
         (select count(*) from plane_vars where worker_id=$1) +
         (select count(*) from plane_secrets where worker_id=$1) +
         coalesce((
           select count(*)
           from plane_workers w
           left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id,
           jsonb_object_keys(
             case when jsonb_typeof(v.row->'jsonVars')='object' then v.row->'jsonVars' else '{}'::jsonb end
           )
           where w.id=$1
         ),0) as count`,
      [worker]
    )
  ).rows
  if (Number(row?.count ?? 0) > OF_MAX_WORKER_ENV_ENTRIES) {
    throw new OfControlError(
      409,
      `Worker environment exceeds ${OF_MAX_WORKER_ENV_ENTRIES} vars/secrets`,
      'OF_WORKER_ENV_LIMIT'
    )
  }
}

async function assertEnvNameAvailable(
  client: PoolClient,
  worker: string,
  name: string,
  source: 'var' | 'secret'
): Promise<void> {
  const otherTable = source === 'var' ? 'plane_secrets' : 'plane_vars'
  const [other] = (
    await client.query(
      `select 1 from ${sqlFragment(otherTable)} where worker_id=$1 and key=$2 limit 1`,
      [worker, name]
    )
  ).rows
  if (other) {
    throw new OfControlError(
      409,
      `${name} is already used by a ${source === 'var' ? 'secret' : 'var'}`
    )
  }
  const [inVersion] = (
    await client.query(
      `select 1
       from plane_workers w
       join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
      where w.id=$1
        and (
          exists (
            select 1
              from jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
             where binding->>'name'=$2
          )
          or (case when jsonb_typeof(v.row->'jsonVars')='object'
            then v.row->'jsonVars' else '{}'::jsonb end) ? $2
          or v.row->>'versionMetadata'=$2
        )
      union all
      select 1 from plane_workflows where worker_id=$1 and binding=$2
      limit 1`,
      [worker, name]
    )
  ).rows
  if (inVersion) {
    throw new OfControlError(409, `${name} is already used by the active version`)
  }
}

export function registerConfig(app: Hono, deps: AdminDeps): void {
  const worker = (c: { req: { param: (k: string) => string } }) => {
    const team = c.req.param('teamId')
    const name = c.req.param('name')
    return workerId(team, name)
  }

  // The worker id is `team:name` — globally unique — so a lookup that skips
  // `cluster_id` resolves the same row through any cell's path. Every
  // vars/secrets/hostname route must pin the worker to `:cellId` or a write
  // issued under the wrong cell silently mutates the real worker.
  const assertWorkerOnCell = async (c: {
    req: { param: (k: string) => string }
  }): Promise<void> => {
    const [row] = await rows(deps, 'select 1 from plane_workers where id=$1 and cluster_id=$2', [
      worker(c),
      c.req.param('cellId'),
    ])
    if (!row) throw new OfControlError(404, 'Worker not found')
  }

  // One transaction and one publication for the whole batch (see
  // `workerEnvBatchInput`): name-availability and the environment budget are
  // enforced inside the same transaction, so a rejected entry rolls back
  // every entry instead of leaving a partial import behind.
  const writeEnvBatch = async (
    c: {
      req: { param: (k: string) => string }
    },
    source: 'var' | 'secret',
    entries: { key: string; value: string }[]
  ) => {
    const id = worker(c)
    return mutateCellAndPublish(
      deps,
      {
        cellId: c.req.param('cellId'),
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: c.req.param('teamId') },
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client) => {
        for (const entry of entries) {
          await assertEnvNameAvailable(client, id, entry.key, source)
          if (source === 'var') {
            await client.query(
              `insert into plane_vars (worker_id, key, value) values ($1,$2,$3)
               on conflict (worker_id, key) do update set value=excluded.value`,
              [id, entry.key, entry.value]
            )
          } else {
            await client.query(
              `insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)
               on conflict (worker_id, key) do update set value=excluded.value`,
              [
                id,
                entry.key,
                deps.secrets.encrypt(entry.value, secretContexts.workerSecret(id, entry.key)),
              ]
            )
          }
        }
        await assertWorkerEnvBudget(client, id)
        if (source === 'var') await bumpWorkerVarsRevision(client, id)
      }
    )
  }

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/vars', async (c) => {
    await assertWorkerOnCell(c)
    const list = await rows(
      deps,
      'select key, value from plane_vars where worker_id=$1 order by key',
      [worker(c)]
    )
    return c.json({ data: { vars: list } })
  })

  app.put('/api/v1/cells/:cellId/teams/:teamId/workers/:name/vars', async (c) => {
    assertNotSystemWorker(c.req.param('name'))
    await assertWorkerOnCell(c)
    const body = parse(workerEnvBatchInput, await readJson(c))
    const mutation = await writeEnvBatch(c, 'var', body.entries)
    return c.json({
      data: { keys: body.entries.map((entry) => entry.key), revision: mutation.revision },
    })
  })

  app.put('/api/v1/cells/:cellId/teams/:teamId/workers/:name/vars/:key', async (c) => {
    // Platform-managed sys-* and preview workers own their configuration
    // through their own lifecycle (the browser-run runner token, preview
    // seeds): the general config routes must not overwrite or delete it.
    assertNotSystemWorker(c.req.param('name'))
    await assertWorkerOnCell(c)
    const k = c.req.param('key')
    parse(key, k)
    const body = parse(workerEnvValueInput, await readJson(c))
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: c.req.param('cellId'),
        cause: 'CONFIG',
        target: { workerId: worker(c), requestTeamId: c.req.param('teamId') },
        beforeCellLock: lockWorkerEnvBeforeCell(worker(c)),
      },
      async (client) => {
        await assertEnvNameAvailable(client, worker(c), k, 'var')
        await client.query(
          `insert into plane_vars (worker_id, key, value) values ($1,$2,$3)
           on conflict (worker_id, key) do update set value=excluded.value`,
          [worker(c), k, body.value]
        )
        await assertWorkerEnvBudget(client, worker(c))
        await bumpWorkerVarsRevision(client, worker(c))
      }
    )
    return c.json({ data: { key: k, value: body.value, revision: mutation.revision } })
  })

  app.delete('/api/v1/cells/:cellId/teams/:teamId/workers/:name/vars/:key', async (c) => {
    // Platform-managed sys-* and preview workers own their configuration
    // through their own lifecycle (the browser-run runner token, preview
    // seeds): the general config routes must not overwrite or delete it.
    assertNotSystemWorker(c.req.param('name'))
    await assertWorkerOnCell(c)
    const id = worker(c)
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: c.req.param('cellId'),
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: c.req.param('teamId') },
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client) => {
        await client.query('delete from plane_vars where worker_id=$1 and key=$2', [
          id,
          c.req.param('key'),
        ])
        await bumpWorkerVarsRevision(client, id)
      }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets', async (c) => {
    await assertWorkerOnCell(c)
    const list = await rows(deps, 'select key from plane_secrets where worker_id=$1 order by key', [
      worker(c),
    ])
    return c.json({ data: { keys: list.map((r) => r.key) } })
  })

  app.put('/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets', async (c) => {
    assertNotSystemWorker(c.req.param('name'))
    await assertWorkerOnCell(c)
    const body = parse(workerEnvBatchInput, await readJson(c))
    const mutation = await writeEnvBatch(c, 'secret', body.entries)
    return c.json({
      data: { keys: body.entries.map((entry) => entry.key), revision: mutation.revision },
    })
  })

  app.put('/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key', async (c) => {
    // Platform-managed sys-* and preview workers own their configuration
    // through their own lifecycle (the browser-run runner token, preview
    // seeds): the general config routes must not overwrite or delete it.
    assertNotSystemWorker(c.req.param('name'))
    await assertWorkerOnCell(c)
    const k = c.req.param('key')
    parse(key, k)
    const body = parse(workerEnvValueInput, await readJson(c))
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: c.req.param('cellId'),
        cause: 'CONFIG',
        target: { workerId: worker(c), requestTeamId: c.req.param('teamId') },
        beforeCellLock: lockWorkerEnvBeforeCell(worker(c)),
      },
      async (client) => {
        await assertEnvNameAvailable(client, worker(c), k, 'secret')
        await client.query(
          `insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)
           on conflict (worker_id, key) do update set value=excluded.value`,
          [
            worker(c),
            k,
            deps.secrets.encrypt(body.value, secretContexts.workerSecret(worker(c), k)),
          ]
        )
        await assertWorkerEnvBudget(client, worker(c))
      }
    )
    return c.json({ data: { key: k, revision: mutation.revision } })
  })

  app.delete('/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key', async (c) => {
    // Platform-managed sys-* and preview workers own their configuration
    // through their own lifecycle (the browser-run runner token, preview
    // seeds): the general config routes must not overwrite or delete it.
    assertNotSystemWorker(c.req.param('name'))
    await assertWorkerOnCell(c)
    const id = worker(c)
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: c.req.param('cellId'),
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: c.req.param('teamId') },
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client) => {
        await client.query('delete from plane_secrets where worker_id=$1 and key=$2', [
          id,
          c.req.param('key'),
        ])
      }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  /**
   * One-click DNS setup for a pending custom hostname. Discovers the domain's
   * Domain Connect provider, checks that our template is onboarded there, and
   * returns a signed apply URL. Every non-actionable outcome is a normal
   * `supported: false` answer: the manual TXT/CNAME instructions remain the
   * universal fallback, so this must never block attaching or verifying.
   */
  app.get(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames/:hostname/domain-connect',
    async (c) => {
      await assertWorkerOnCell(c)
      const id = worker(c)
      const host = normalizeHostname(c.req.param('hostname'))
      let [row] = await rows(
        deps,
        `select verification_token, verification_expires_at from plane_hostnames
           where worker_id=$1 and hostname=$2 and kind='CUSTOM'`,
        [id, host]
      )
      if (!row) {
        const [challenge] = await hostnamePreemptionChallenges(deps.pool, {
          workerId: id,
          hostname: host,
          includeExpired: true,
        })
        row = challenge
          ? {
              verification_token: challenge.token,
              verification_expires_at: challenge.expiresAt,
            }
          : undefined
      }
      if (!row) throw new OfControlError(404, 'Hostname not found', 'OF_HOSTNAME_NOT_FOUND')
      if (!deps.domainConnect) {
        return c.json({ data: { supported: false, reason: 'not_configured' } })
      }
      const cnameTarget = defaultHostnameFor(deps, c.req.param('name'))
      if (!cnameTarget) {
        return c.json({ data: { supported: false, reason: 'no_cname_target' } })
      }
      const token = typeof row.verification_token === 'string' ? row.verification_token : null
      const expiresAt = row.verification_expires_at
      const expiresMs =
        expiresAt instanceof Date
          ? expiresAt.getTime()
          : typeof expiresAt === 'string'
            ? Date.parse(expiresAt)
            : Number.NaN
      if (!token || !Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        return c.json({ data: { supported: false, reason: 'verification_expired' } })
      }
      const offer = await domainConnectOffer({
        hostname: host,
        verificationToken: token,
        cnameTarget,
        config: deps.domainConnect.config,
        ...(deps.resolveHostnameTxt ? { resolveTxt: deps.resolveHostnameTxt } : {}),
        ...(deps.domainConnect.http ? { http: deps.domainConnect.http } : {}),
      })
      return c.json({ data: offer })
    }
  )

  /**
   * Cell-wide view of custom hostnames needing their own certificate: verified,
   * route-enabled, and outside the platform wildcard's single-label coverage.
   * The TLS materializer consumes this — platform-suffix hostnames are already
   * covered by the DNS-01 wildcard and must not burn per-host ACME budget.
   */
  app.get('/api/v1/cells/:cellId/hostnames/external', async (c) => {
    const cell = c.req.param('cellId')
    const base = deps.defaultWorkerDomain?.toLowerCase()
    const limitParam = c.req.query('limit')
    const pageSize = limitParam === undefined ? null : Number(limitParam)
    if (pageSize !== null && (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500))
      throw new OfControlError(400, 'limit must be an integer between 1 and 500')
    const cursor = c.req.query('cursor')
    if (cursor !== undefined) parse(hostname, cursor)
    const paged = pageSize !== null || cursor !== undefined
    const list = await rows(
      deps,
      `select distinct h.hostname from plane_hostnames h
         left join plane_workers w on w.id=h.worker_id
         left join plane_containers ct on ct.container_id=h.container_id and ct.deleted_at is null
        where coalesce(w.cluster_id, ct.cluster_id)=$1
          and h.kind='CUSTOM' and h.status='VERIFIED' and h.route_enabled
          and ($2::text is null or h.hostname>$2)
        order by h.hostname
        ${paged ? 'limit $3' : ''}`,
      paged ? [cell, cursor ?? null, pageSize ?? 500] : [cell, null]
    )
    const hostnames = list
      .map((r) => String(r.hostname).toLowerCase())
      .filter((hostname) => {
        if (!base) return true
        if (!hostname.endsWith('.' + base)) return true
        // Single-label subdomains of the platform base are wildcard-covered.
        return hostname.slice(0, -(base.length + 1)).includes('.')
      })
    const nextCursor =
      paged && list.length === (pageSize ?? 500) ? String(list[list.length - 1]!.hostname) : null
    return c.json({ data: { hostnames, ...(paged ? { nextCursor } : {}) } })
  })

  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames', async (c) => {
    const cell = c.req.param('cellId')
    const id = worker(c)
    const [row] = await rows(deps, 'select id from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!row) throw new OfControlError(404, 'Worker not found')
    const body = parse(addHostnameInput, await readJson(c))
    auditHint(c, { details: { hostname: body.hostname } })
    const normalized = validateCustomHostname(body.hostname, {
      workerBaseDomain: deps.defaultWorkerDomain,
      reservedWorkerLabels: deps.reservedWorkerLabels,
      previewDomain: deps.previewDomain,
    })
    const mutation = await mutateCellAndPublish(
      deps,
      { cellId: cell, cause: 'CONFIG', publish: false },
      async (client) => {
        let claim
        try {
          claim = await claimHostname(client, {
            workerId: id,
            hostname: normalized,
            status: 'PENDING',
            kind: 'CUSTOM',
          })
        } catch (error) {
          // A pending claim is not a deed. When unverified custom rows are
          // all that blocks this worker, the claimant receives its own
          // challenge instead of a refusal: whoever proves the TXT record
          // first verifies, so a squatter cannot renew their way past the
          // real DNS owner. Verified or managed occupancy keeps the 409.
          const taken = error instanceof OfControlError && error.errorCode === 'OF_HOSTNAME_TAKEN'
          if (!taken || !(await hostnameSquattableByOthers(client, normalized))) throw error
          const challenge = await issueHostnameChallenge(client, {
            hostname: normalized,
            workerId: id,
            token: randomBytes(24).toString('base64url'),
          })
          return {
            status: 'PENDING' as const,
            preemption: true,
            verification: {
              name: `_openflare.${normalized}`,
              value: challenge.token,
              expiresAt: challenge.expiresAt,
            },
          }
        }
        if (claim.kind === 'MANAGED') return { status: claim.status }
        const [challenge] = (
          await client.query(
            `update plane_hostnames set
           verification_token=case when verification_expires_at > now() then verification_token else $2 end,
           verification_expires_at=case when verification_expires_at > now() then verification_expires_at else now()+interval '24 hours' end
         where id=$1 and verified_at is null returning verification_token, verification_expires_at`,
            [claim.id, randomBytes(24).toString('base64url')]
          )
        ).rows
        return {
          status: claim.status,
          ...(challenge
            ? {
                verification: {
                  name: `_openflare.${normalized}`,
                  value: challenge.verification_token,
                  expiresAt: challenge.verification_expires_at,
                },
              }
            : {}),
        }
      }
    )
    return c.json(
      {
        data: {
          hostname: normalized,
          ...mutation.result,
          revision: null,
          ...(await configureCloudflareDns(
            c,
            deps,
            c.req.param('teamId'),
            normalized,
            mutation.result.verification?.value,
            defaultHostnameFor(deps, c.req.param('name'))
          )),
        },
      },
      201
    )
  })

  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames/:hostname/verify',
    async (c) => {
      await assertWorkerOnCell(c)
      const id = worker(c)
      const cell = c.req.param('cellId')
      const host = normalizeHostname(c.req.param('hostname'))
      const [challenge] = await rows(
        deps,
        `select id, verification_token, team_id from plane_hostnames
      where worker_id=$1 and hostname=$2 and kind='CUSTOM' and verification_expires_at > now()`,
        [id, host]
      )
      // No claim of our own — a preemption challenge issued while another
      // claimant squats the pending row is equally proof-worthy: the TXT
      // record demonstrates the same DNS control either way.
      let preemptionToken: string | null = null
      if (!challenge?.verification_token) {
        const [row] = await rows(
          deps,
          `select token from plane_hostname_challenges
             where hostname=$1 and worker_id=$2 and expires_at > now()`,
          [host, id]
        )
        preemptionToken = (row?.token as string | undefined) ?? null
        if (!preemptionToken)
          throw new OfControlError(409, 'Attach this hostname to request a current TXT record')
      }
      const expectedToken = (challenge?.verification_token as string | undefined) ?? preemptionToken
      if (!expectedToken)
        throw new OfControlError(409, 'Attach this hostname to request a current TXT record')
      let records: string[][]
      try {
        const name = `_openflare.${host}`
        records = deps.resolveHostnameTxt
          ? await deps.resolveHostnameTxt(name)
          : await new Resolver({ timeout: 2000, tries: 2 }).resolveTxt(name)
      } catch {
        throw new OfControlError(409, 'TXT record unavailable. Check DNS and retry.')
      }
      if (!records.some((r) => r.join('') === expectedToken))
        throw new OfControlError(409, 'TXT record does not match')
      const { revision } = await mutateCellAndPublish(
        deps,
        {
          cellId: cell,
          cause: 'CONFIG',
          target: { workerId: id, requestTeamId: c.req.param('teamId') },
        },
        async (client) => {
          if (!challenge) {
            // A preempting challenger becomes routable here too, so the
            // release cooldown bites before the squatting claim is replaced.
            await assertReleaseCooldownClear(client, host, c.req.param('teamId') ?? null)
            const won = await preemptHostnameClaim(client, {
              hostname: host,
              workerId: id,
              token: expectedToken,
            })
            if (!won) throw new OfControlError(409, 'Verification changed. Refresh the hostname.')
            return
          }
          await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
            `plane-hostname:${host}`,
          ])
          // The claim was PENDING at insert, so it never faced the release
          // cooldown: becoming routable is the moment the window must bite.
          await assertReleaseCooldownClear(
            client,
            host,
            (challenge.team_id as string | null) ?? null
          )
          const updated = await client.query(
            `update plane_hostnames set status='VERIFIED', verified_at=now(),
        last_checked_at=now(), verification_error=null, verification_token=null, verification_expires_at=null,
        tls_status=null, tls_error=null, tls_error_kind=null, tls_checked_at=null, cert_expires_at=null,
        tls_action_required=false, tls_next_retry_at=null
        where id=$1 and worker_id=$2 and verification_token=$3 and verification_expires_at > now()`,
            [challenge.id, id, challenge.verification_token]
          )
          if (!updated.rowCount)
            throw new OfControlError(409, 'Verification changed. Refresh the hostname.')
          await client.query('delete from plane_hostname_challenges where hostname=$1', [host])
        }
      )
      return c.json({ data: { hostname: host, status: 'VERIFIED', revision } })
    }
  )

  /**
   * On-demand TLS probe for one verified custom hostname. Runs the same
   * probe+persist pipeline as the background sweep and returns the fresh
   * verdict, so an operator who just fixed DNS gets immediate feedback
   * instead of waiting for the next cadence. A recent verdict is served from
   * the store rather than re-probed (see runManualTlsCheck) — every handshake
   * can trigger an edge issuance attempt, so retries are rate-limited per host.
   */
  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames/:hostname/tls-check',
    async (c) => {
      await assertWorkerOnCell(c)
      const tls = deps.tlsVerification
      if (!tls) {
        throw new OfControlError(
          503,
          'TLS verification is not configured on this plane',
          'OF_TLS_PROBE_NOT_CONFIGURED'
        )
      }
      const id = worker(c)
      const host = normalizeHostname(c.req.param('hostname'))
      const [row] = await rows(
        deps,
        `select id, hostname, kind, status, verified_at, tls_status, tls_error, tls_error_kind,
           tls_checked_at, cert_expires_at, tls_action_required, tls_next_retry_at, route_enabled, team_id
           from plane_hostnames where worker_id=$1 and hostname=$2`,
        [id, host]
      )
      if (!row) throw new OfControlError(404, 'Hostname not found', 'OF_HOSTNAME_NOT_FOUND')
      if (row.kind !== 'CUSTOM') {
        throw new OfControlError(
          409,
          'Managed hostnames use the platform wildcard certificate — there is no per-hostname TLS lifecycle to check'
        )
      }
      if (row.status !== 'VERIFIED') {
        throw new OfControlError(
          409,
          'Verify DNS ownership first — the edge never routes unverified hostnames, so there is nothing to probe'
        )
      }
      if (row.route_enabled === false) {
        throw new OfControlError(
          409,
          'Enable the hostname route first — the edge does not serve disabled routes, so there is nothing to probe'
        )
      }
      const data = await runManualTlsCheck(
        {
          pool: deps.pool,
          probe: tls.probe,
          probeConfig: tls.probeConfig,
          pendingWindowMs: tls.pendingWindowMs,
          intervalMs: tls.intervalMs,
          limiter: tls.limiter,
        },
        row
      )
      return c.json({ data })
    }
  )

  app.put('/api/v1/cells/:cellId/teams/:teamId/workers/:name/default-hostname', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const id = worker(c)
    const body = parse(defaultHostnameInput, await readJson(c))
    const host = normalizeHostname(body.hostname)
    const data = await runPlaneCellClientTransaction(
      deps.pool,
      cellId,
      async (tx, client) => {
        const owner = await client.query(
          'select 1 from plane_workers where id=$1 and cluster_id=$2 for share',
          [id, cellId]
        )
        if (!owner.rowCount) throw new OfControlError(404, 'Worker not found')
        await assertHostnameWritesSafe(client)
        const existing = (
          await client.query(
            'select kind,route_enabled,route_revision from plane_hostnames where worker_id=$1 and hostname=$2 for update',
            [id, host]
          )
        ).rows[0]
        if (existing && existing.kind !== 'MANAGED')
          throw new OfControlError(409, 'This hostname is attached as a custom domain')
        if (!existing && defaultHostnameFor(deps, name) !== host)
          throw new OfControlError(404, 'Managed hostname not found')
        if ((!existing && !body.enabled) || existing?.route_enabled === body.enabled) {
          return {
            hostname: host,
            enabled: body.enabled,
            revision: existing?.route_revision == null ? null : Number(existing.route_revision),
          }
        }
        if (!existing)
          await claimHostname(client, {
            workerId: id,
            hostname: host,
            status: 'VERIFIED',
            kind: 'MANAGED',
          })
        await client.query(
          'update plane_hostnames set route_enabled=$3 where worker_id=$1 and hostname=$2',
          [id, host, body.enabled]
        )
        const revision = deps.signing
          ? await publishCellInTransaction(tx, {
              cellId,
              requestTeamId: teamId,
              workerId: id,
              cause: 'CONFIG',
              signing: deps.signing,
            })
          : null
        await client.query(
          'update plane_hostnames set route_revision=$3 where worker_id=$1 and hostname=$2',
          [id, host, revision]
        )
        return { hostname: host, enabled: body.enabled, revision }
      },
      { beforeCellLock: lockWorkerEnvBeforeCell(id) }
    )
    return c.json({ data })
  })

  app.delete('/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames/:hostname', async (c) => {
    await assertWorkerOnCell(c)
    // Deletion is not a new claim: canonicalize the lookup without applying
    // create-time reserved-label policy, so a legacy reserved row can still
    // be removed through the same API.
    const normalized = normalizeHostname(c.req.param('hostname'))
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: c.req.param('cellId'),
        cause: 'CONFIG',
        target: { workerId: worker(c), requestTeamId: c.req.param('teamId') },
        beforeCellLock: lockWorkerEnvBeforeCell(worker(c)),
      },
      async (client) => {
        const deleted = await client.query(
          'delete from plane_hostnames where worker_id=$1 and hostname=$2',
          [worker(c), normalized]
        )
        const deletedChallenge = await client.query(
          'delete from plane_hostname_challenges where worker_id=$1 and hostname=$2',
          [worker(c), normalized]
        )
        if (deleted.rowCount === 0 && deletedChallenge.rowCount === 0)
          throw new OfControlError(404, 'Hostname not found')
      }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })
}
