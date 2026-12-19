import type { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { recordAudit, resolveAuditActor } from '../audit.js'
import { STEP_UP_ACTIONS, STEP_UP_CATEGORIES, type StepUpCategory } from '../stepUp/catalog.js'
import {
  applyPolicyUpdate,
  effectivePolicy,
  policyDiff,
  presetOf,
  stepUpPolicyUpdateInput,
  type StepUpPolicy,
} from '../stepUp/policy.js'
import { type AdminDeps, iso, parse, readJson, requireMasterToken, rows } from './context.js'
import { STEP_UP_POLICY_COLUMNS as POLICY_COLUMNS } from '../stepUp/enforce.js'

/**
 * Step-up action catalog and policy (2FA step-up design, #374). Master only
 * (the admin token or an admin console session): no API key (not even `*`),
 * member or worker token may read or change which actions need a second
 * factor.
 *
 *   GET /api/v1/auth/step-up/actions   the catalog, grouped by category
 *   GET /api/v1/auth/step-up/policy    the effective policy
 *   PUT /api/v1/auth/step-up/policy    partial update, audited; itself the
 *                                      always-protected `auth.policy.update`
 *
 * An installation set up through first-run setup has owner accounts and
 * always asks owners and admins for a second factor: `requireEnrollment`
 * cannot go below `admin` there (`requireEnrollmentMin`).
 *
 * Enforcement: stepUp/enforce.ts.
 */

const PREFIX = '/api/v1/auth/step-up'

type EnrollmentFloor = 'off' | 'admin'

async function enrollmentFloor(db: Parameters<typeof rows>[0]): Promise<EnrollmentFloor> {
  const [state] = await rows(
    db,
    'select 1 from plane_setup_state where id = 1 and completed_at is not null'
  )
  return state ? 'admin' : 'off'
}

function policyBody(policy: StepUpPolicy, floor: EnrollmentFloor, row?: Record<string, unknown>) {
  return {
    preset: presetOf(policy.actions),
    requireEnrollment: policy.requireEnrollment,
    requireEnrollmentMin: floor,
    signInRequired: policy.signInRequired,
    graceMinutes: policy.graceMinutes,
    memberBearerAllowed: policy.memberBearerAllowed,
    actions: policy.actions,
    updatedAt: row ? iso(row.updated_at) : null,
    updatedBy: row?.updated_by == null ? null : String(row.updated_by),
  }
}

export function stepUpCatalogBody() {
  return {
    categories: (Object.entries(STEP_UP_CATEGORIES) as [StepUpCategory, string][]).map(
      ([id, label]) => ({
        id,
        label,
        actions: STEP_UP_ACTIONS.filter((a) => a.category === id).map((a) => ({
          id: a.id,
          label: a.label,
          risk: a.risk,
          recommended: a.recommended,
          alwaysProtected: a.alwaysProtected,
          mutation: a.mutation,
          reserved: a.routes.length === 0,
        })),
      })
    ),
  }
}

export function registerStepUp(app: Hono, deps: AdminDeps): void {
  // Hard master-token gate, independent of the scope matrix (where `auth` is
  // not an API-key resource and so already master-only).
  app.use(`${PREFIX}/*`, async (c, next) => {
    requireMasterToken(c, deps, 'OF_STEP_UP_MASTER_ONLY', 'The step-up policy requires the admin')
    await next()
  })

  app.get('/api/v1/auth/step-up/actions', (c) => c.json({ data: stepUpCatalogBody() }))

  app.get('/api/v1/auth/step-up/policy', async (c) => {
    const [row] = await rows(
      deps,
      `select ${POLICY_COLUMNS} from plane_step_up_policy where id = 1`
    )
    return c.json({ data: policyBody(effectivePolicy(row), await enrollmentFloor(deps), row) })
  })

  app.put('/api/v1/auth/step-up/policy', async (c) => {
    const update = parse(stepUpPolicyUpdateInput, await readJson(c))
    const actor = resolveAuditActor(c)
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      try {
        await client.query(
          'insert into plane_step_up_policy (id) values (1) on conflict do nothing'
        )
        const [current] = await rows(
          client,
          `select ${POLICY_COLUMNS} from plane_step_up_policy where id = 1 for update`
        )
        // A row created just now holds column defaults and an empty action
        // map, which is exactly the Recommended effective policy.
        const before = effectivePolicy(current)
        const result = applyPolicyUpdate(before, update)
        if ('error' in result) {
          const message =
            result.error.code === 'OF_STEP_UP_ALWAYS_PROTECTED'
              ? `Action ${result.error.action} is always protected and cannot be set to off`
              : `Unknown step-up action: ${result.error.action}`
          throw new OfControlError(400, message, result.error.code)
        }
        const after = result.policy
        const floor = await enrollmentFloor(client)
        if (floor === 'admin' && after.requireEnrollment === 'off')
          throw new OfControlError(
            400,
            'Owners and admins must always enroll a second factor on this installation',
            'OF_STEP_UP_ENROLLMENT_FLOOR'
          )
        const [saved] = await rows(
          client,
          `update plane_step_up_policy
              set require_enrollment = $1, sign_in_required = $2, grace_minutes = $3,
                  member_bearer_allowed = $4, actions = $5::jsonb,
                  updated_at = now(), updated_by = $6
            where id = 1
        returning ${POLICY_COLUMNS}`,
          [
            after.requireEnrollment,
            after.signInRequired,
            after.graceMinutes,
            after.memberBearerAllowed,
            JSON.stringify(after.actions),
            actor.id ? `${actor.kind}:${actor.id}` : actor.kind,
          ]
        )
        await recordAudit(
          c,
          {
            action: 'auth.policy.updated',
            resourceKind: 'auth.policy',
            resourceId: 'step-up',
            details: {
              ...(update.preset ? { preset: update.preset } : {}),
              presetBefore: presetOf(before.actions),
              presetAfter: presetOf(after.actions),
              ...policyDiff(before, after),
            },
          },
          client
        )
        await client.query('commit')
        return c.json({ data: policyBody(after, floor, saved) })
      } catch (e) {
        await client.query('rollback').catch(() => {})
        throw e
      }
    } finally {
      client.release()
    }
  })
}
