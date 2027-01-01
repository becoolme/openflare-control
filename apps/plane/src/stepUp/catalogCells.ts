import { STEP_UP_CELL_ROUTE as CELL, type StepUpCatalogEntry } from './catalogCommon.js'

/** Routine cell lifecycle operations: registration, edge wiring, draining,
 * publication, cell ops and node upgrades. They sit in the operations
 * category, `off` by default; cell token rotation and deletion stay in the
 * identity and destructive groups of the main catalog. */
export const CELL_OPERATION_ENTRIES: readonly StepUpCatalogEntry[] = [
  ['cells.create', 'medium', 'Register a cell', ['POST /api/v1/cells']],
  ['cells.endpoint.set', 'medium', "Set a cell's endpoint", [`PUT ${CELL}/endpoint`]],
  ['cells.endpoint.delete', 'medium', "Remove a cell's endpoint", [`DELETE ${CELL}/endpoint`]],
  ['cells.status.set', 'medium', "Change a cell's status", [`PUT ${CELL}/status`]],
  ['cells.upgrade', 'medium', "Upgrade a cell's node", [`POST ${CELL}/upgrade`]],
  ['cells.publish', 'medium', 'Publish desired state to a cell', [`POST ${CELL}/publish`]],
  ['cells.op.submit', 'medium', 'Submit a cell operation', [`POST ${CELL}/cell-ops`]],
]
