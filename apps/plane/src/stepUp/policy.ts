/**
 * Step-up policy model: presets, the stored-row → effective-policy merge,
 * the update input and the pure resolver `requiredStepUp`.
 *
 * Nothing here enforces anything. A later phase calls `requiredStepUp` with
 * the action id of the request (`stepUpActionOf`) and the effective policy.
 */
import { z } from 'zod'
import { STEP_UP_ACTIONS, STEP_UP_MODES, type StepUpMode, stepUpAction } from './catalog.js'

export const REQUIRE_ENROLLMENT = ['off', 'admin', 'everyone'] as const
export type RequireEnrollment = (typeof REQUIRE_ENROLLMENT)[number]

export const STEP_UP_PRESETS = ['recommended', 'strict', 'off'] as const
export type StepUpPreset = (typeof STEP_UP_PRESETS)[number]

export const GRACE_MINUTES_MIN = 1
export const GRACE_MINUTES_MAX = 60
export const GRACE_MINUTES_DEFAULT = 5

export interface StepUpSettings {
  requireEnrollment: RequireEnrollment
  /** Ask for the second factor at every sign-in once one is enrolled. */
  signInRequired: boolean
  graceMinutes: number
  /** Whether a member `ofm_` Bearer credential may perform protected
   *  actions without an interactive step-up. Only members without a second
   *  factor get this far: a member holding one is refused before any route. */
  memberBearerAllowed: boolean
}

export interface StepUpPolicy extends StepUpSettings {
  /** Mode of every cataloged action, always complete. */
  actions: Record<string, StepUpMode>
}

export const DEFAULT_SETTINGS: StepUpSettings = {
  requireEnrollment: 'off',
  signInRequired: true,
  graceMinutes: GRACE_MINUTES_DEFAULT,
  memberBearerAllowed: false,
}

const RANK: Record<StepUpMode, number> = { off: 0, grace: 1, always: 2 }
const atLeast = (mode: StepUpMode, floor: StepUpMode): StepUpMode =>
  RANK[mode] >= RANK[floor] ? mode : floor

/** Per-action modes of a preset. Always-protected actions never drop below
 * `grace`, so even the Off preset keeps them. */
export function presetModes(preset: StepUpPreset): Record<string, StepUpMode> {
  const out: Record<string, StepUpMode> = {}
  for (const action of STEP_UP_ACTIONS) {
    let mode: StepUpMode
    if (preset === 'recommended') mode = action.recommended
    else if (preset === 'strict')
      mode = action.mutation ? atLeast(action.recommended, 'grace') : action.recommended
    else mode = 'off'
    out[action.id] = action.alwaysProtected ? atLeast(mode, 'grace') : mode
  }
  return out
}

export function recommendedPolicy(): StepUpPolicy {
  return { ...DEFAULT_SETTINGS, actions: presetModes('recommended') }
}

/** The preset whose modes equal `actions` exactly, or `custom`. */
export function presetOf(actions: Record<string, StepUpMode>): StepUpPreset | 'custom' {
  for (const preset of STEP_UP_PRESETS) {
    const modes = presetModes(preset)
    if (STEP_UP_ACTIONS.every((a) => modes[a.id] === actions[a.id])) return preset
  }
  return 'custom'
}

const isMode = (v: unknown): v is StepUpMode =>
  typeof v === 'string' && (STEP_UP_MODES as readonly string[]).includes(v)

/**
 * Merge a stored row (or none) into a complete policy. Ids missing from the
 * row take their Recommended mode (actions added by later releases start
 * protected as recommended); ids no longer in the catalog are dropped; an
 * always-protected action stored as `off` is clamped back to `grace`.
 */
export function effectivePolicy(row?: {
  require_enrollment?: unknown
  sign_in_required?: unknown
  grace_minutes?: unknown
  member_bearer_allowed?: unknown
  actions?: unknown
}): StepUpPolicy {
  const policy = recommendedPolicy()
  if (!row) return policy
  if ((REQUIRE_ENROLLMENT as readonly unknown[]).includes(row.require_enrollment))
    policy.requireEnrollment = row.require_enrollment as RequireEnrollment
  if (typeof row.sign_in_required === 'boolean') policy.signInRequired = row.sign_in_required
  const grace = Number(row.grace_minutes)
  if (Number.isInteger(grace) && grace >= GRACE_MINUTES_MIN && grace <= GRACE_MINUTES_MAX)
    policy.graceMinutes = grace
  if (typeof row.member_bearer_allowed === 'boolean')
    policy.memberBearerAllowed = row.member_bearer_allowed
  const stored =
    row.actions && typeof row.actions === 'object' ? (row.actions as Record<string, unknown>) : {}
  for (const action of STEP_UP_ACTIONS) {
    const mode = stored[action.id]
    if (!isMode(mode)) continue
    policy.actions[action.id] = action.alwaysProtected ? atLeast(mode, 'grace') : mode
  }
  return policy
}

export const stepUpPolicyUpdateInput = z
  .object({
    /** Reset every action mode to the preset before `actions` applies. */
    preset: z.enum(STEP_UP_PRESETS).optional(),
    requireEnrollment: z.enum(REQUIRE_ENROLLMENT).optional(),
    signInRequired: z.boolean().optional(),
    graceMinutes: z.number().int().min(GRACE_MINUTES_MIN).max(GRACE_MINUTES_MAX).optional(),
    memberBearerAllowed: z.boolean().optional(),
    /** Action id → mode, or null to reset that action to its Recommended
     * mode. Ids are checked against the catalog when applied
     * (OF_STEP_UP_UNKNOWN_ACTION), not by shape here. */
    actions: z.record(z.string().min(1).max(120), z.enum(STEP_UP_MODES).nullable()).optional(),
  })
  .strict()
export type StepUpPolicyUpdate = z.infer<typeof stepUpPolicyUpdateInput>

export type StepUpUpdateError =
  | { code: 'OF_STEP_UP_UNKNOWN_ACTION'; action: string }
  | { code: 'OF_STEP_UP_ALWAYS_PROTECTED'; action: string }

/** Apply an update to the current policy. Omitted fields keep their value.
 * Returns an error instead of a policy for unknown ids or an attempt to
 * turn an always-protected action off. */
export function applyPolicyUpdate(
  current: StepUpPolicy,
  update: StepUpPolicyUpdate
): { policy: StepUpPolicy } | { error: StepUpUpdateError } {
  for (const [id, mode] of Object.entries(update.actions ?? {})) {
    const action = stepUpAction(id)
    if (!action) return { error: { code: 'OF_STEP_UP_UNKNOWN_ACTION', action: id } }
    if (action.alwaysProtected && mode === 'off')
      return { error: { code: 'OF_STEP_UP_ALWAYS_PROTECTED', action: id } }
  }
  const actions = update.preset ? presetModes(update.preset) : { ...current.actions }
  for (const [id, mode] of Object.entries(update.actions ?? {}))
    actions[id] = mode ?? stepUpAction(id)!.recommended
  return {
    policy: {
      requireEnrollment: update.requireEnrollment ?? current.requireEnrollment,
      signInRequired: update.signInRequired ?? current.signInRequired,
      graceMinutes: update.graceMinutes ?? current.graceMinutes,
      memberBearerAllowed: update.memberBearerAllowed ?? current.memberBearerAllowed,
      actions,
    },
  }
}

const SETTING_FIELDS = [
  'requireEnrollment',
  'signInRequired',
  'graceMinutes',
  'memberBearerAllowed',
] as const

/** Action changes listed in an audit event; the total is always recorded. */
export const AUDIT_ACTION_CHANGES_MAX = 30

/**
 * Before/after diff for the `auth.policy.updated` audit event. Action ids are
 * values, never object keys: the audit sanitizer redacts keys that look like
 * secrets (`workers.secret.set`, `cells.token.rotate`, ...).
 */
export function policyDiff(before: StepUpPolicy, after: StepUpPolicy) {
  const settings = SETTING_FIELDS.filter((f) => before[f] !== after[f]).map((field) => ({
    field,
    before: before[field],
    after: after[field],
  }))
  const changes = STEP_UP_ACTIONS.filter((a) => before.actions[a.id] !== after.actions[a.id]).map(
    (a) => ({ action: a.id, before: before.actions[a.id], after: after.actions[a.id] })
  )
  return {
    settings,
    actionChanges: changes.slice(0, AUDIT_ACTION_CHANGES_MAX),
    actionChangesTotal: changes.length,
  }
}

export interface StepUpRequirement {
  action: string
  mode: Exclude<StepUpMode, 'off'>
  /** For `grace`: how recent a verification satisfies the requirement. */
  graceMinutes: number
}

/**
 * What the policy requires before `actionId` may run, or null when nothing
 * is required. Unknown ids require nothing here: the coverage test keeps
 * every route cataloged, and enforcement decides how to treat a gap. Always
 * protected actions resolve to at least `grace` whatever the policy says.
 */
export function requiredStepUp(actionId: string, policy: StepUpPolicy): StepUpRequirement | null {
  const action = stepUpAction(actionId)
  if (!action) return null
  let mode: StepUpMode = policy.actions[actionId] ?? action.recommended
  if (action.alwaysProtected) mode = atLeast(mode, 'grace')
  if (mode === 'off') return null
  return { action: actionId, mode, graceMinutes: policy.graceMinutes }
}
