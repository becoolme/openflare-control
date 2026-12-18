/**
 * Preflight for cross-cell container migrations, built on the rollback
 * planner. A migration may only leave `planned` when the frozen deployment
 * can still be obtained where it is about to run and the source container is
 * still present for the in-place restart a rollback needs.
 *
 * The planner stays pure; the management API supplies the facts it can observe
 * (source runtime evidence) or the conservative defaults it already uses for
 * rollback previews (no target image cache, a frozen digest treated as a
 * registry re-pull).
 */
import {
  planContainerRollback,
  type ContainerRollbackFacts,
  type ContainerRollbackMode,
  type ContainerRollbackPlan,
  type ContainerRollbackTarget,
  type ContainerRollbackUnavailableReason,
} from './containerRollbackPlanner.js'

export type ContainerMigrationPreflightSide = 'source' | 'target'

export interface ContainerMigrationPreflightSideInput {
  target: ContainerRollbackTarget
  facts: ContainerRollbackFacts
}

export interface ContainerMigrationPreflightInput {
  source: ContainerMigrationPreflightSideInput
  target: ContainerMigrationPreflightSideInput
}

export type ContainerMigrationPreflightRefusalReason =
  ContainerRollbackUnavailableReason | 'source-not-in-place' | 'target-not-deployable'

export interface ContainerMigrationPreflightRefusal {
  ok: false
  side: ContainerMigrationPreflightSide
  reason: ContainerMigrationPreflightRefusalReason
  explanation: string
  source: ContainerRollbackPlan
  target: ContainerRollbackPlan
}

export interface ContainerMigrationPreflightApproval {
  ok: true
  source: ContainerRollbackPlan
  target: ContainerRollbackPlan
}

export type ContainerMigrationPreflightResult =
  ContainerMigrationPreflightApproval | ContainerMigrationPreflightRefusal

/** Modes that prove the frozen image can be obtained before the target runs
 * the workload. `in-place` cannot apply before the first target deployment;
 * the other three are exactly the local cache, the registry digest and the
 * recorded source commit. */
const TARGET_DEPLOYABLE_MODES: ReadonlySet<ContainerRollbackMode> = new Set([
  'redeploy-pinned',
  're-pull-digest',
  'rebuild-from-commit',
])

function refusal(
  side: ContainerMigrationPreflightSide,
  plan: ContainerRollbackPlan,
  reason: ContainerMigrationPreflightRefusalReason,
  source: ContainerRollbackPlan,
  target: ContainerRollbackPlan,
  explanation = plan.explanation
): ContainerMigrationPreflightRefusal {
  return { ok: false, side, reason, explanation, source, target }
}

/**
 * Prove both halves of a migration before any workload moves:
 *
 * - the source still runs a container for the frozen deployment, so a
 *   rollback can restore it in place;
 * - the target can obtain the frozen image by cached redeploy, digest re-pull
 *   or rebuild from the recorded commit.
 *
 * A refusal carries the planner's reason and explanation so the operator sees
 * the same evidence the rollback surface would show.
 */
export function preflightContainerMigration(
  input: ContainerMigrationPreflightInput
): ContainerMigrationPreflightResult {
  const source = planContainerRollback(input.source.target, input.source.facts)
  const target = planContainerRollback(input.target.target, input.target.facts)

  if (!source.rollbackable) {
    return refusal('source', source, source.reason ?? 'no-rollback-source', source, target)
  }
  if (source.mode !== 'in-place') {
    return refusal(
      'source',
      source,
      'source-not-in-place',
      source,
      target,
      `${source.explanation} A migration rollback only restarts the existing source container in place.`
    )
  }
  if (!target.rollbackable) {
    return refusal('target', target, target.reason ?? 'no-rollback-source', source, target)
  }
  if (target.mode === null || !TARGET_DEPLOYABLE_MODES.has(target.mode)) {
    return refusal(
      'target',
      target,
      'target-not-deployable',
      source,
      target,
      `${target.explanation} A migration requires the frozen image on a target that has no deployment yet.`
    )
  }
  return { ok: true, source, target }
}
