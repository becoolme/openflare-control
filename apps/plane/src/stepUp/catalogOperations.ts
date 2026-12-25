import { STEP_UP_CELL_ROUTE as CELL, type StepUpCatalogEntry } from './catalogCommon.js'

export const OPERATIONS_ENTRIES: readonly StepUpCatalogEntry[] = [
  ['cells.create', 'medium', 'Register a cell', ['POST /api/v1/cells']],
  ['cells.endpoint.set', 'medium', "Set a cell's endpoint", [`PUT ${CELL}/endpoint`]],
  ['cells.endpoint.delete', 'medium', "Remove a cell's endpoint", [`DELETE ${CELL}/endpoint`]],
  ['cells.status.set', 'medium', "Change a cell's status", [`PUT ${CELL}/status`]],
  ['cells.publish', 'medium', 'Publish desired state to a cell', [`POST ${CELL}/publish`]],
  ['cells.op.submit', 'medium', 'Submit a cell operation', [`POST ${CELL}/cell-ops`]],
  ['backups.create', 'low', 'Start a backup', ['POST /api/v1/backups']],
  ['system.settings.update', 'critical', 'Change system settings', ['PUT /api/v1/system/settings']],
  ['backups.settings.set', 'medium', 'Change backup settings', ['PUT /api/v1/backups/settings']],
  [
    'backups.volume.run',
    'low',
    'Back up a volume now',
    ['POST /api/v1/backups/volumes/:volumeId/run'],
  ],
  [
    'backups.volume_restore.prepare',
    'high',
    'Prepare a staged volume restore',
    ['POST /api/v1/backups/volumes/:volumeId/backups/:backupId/restore'],
  ],
  [
    'backups.volume_restore.apply',
    'critical',
    'Apply a staged volume restore',
    ['POST /api/v1/backups/volumes/:volumeId/restores/:restoreId/apply'],
  ],
  [
    'backups.volume.protect',
    'medium',
    'Protect or unprotect a volume backup from retention',
    ['PUT /api/v1/backups/volumes/:volumeId/backups/:backupId/protection'],
  ],
  [
    'backups.volume_policy.set',
    'medium',
    'Set a volume backup policy',
    ['PUT /api/v1/backups/volumes/policies'],
  ],
  [
    'backups.volume_policy.delete',
    'medium',
    'Delete a volume backup policy',
    ['DELETE /api/v1/backups/volumes/policies'],
  ],
  [
    'notifications.channel.test',
    'low',
    'Send a test installation notification',
    ['POST /api/v1/notifications/channels/:channelId/test'],
  ],
  ['maintenance.prune', 'medium', 'Prune retained data now', ['POST /api/v1/maintenance/prune']],
  [
    'metrics.alert_rule.create',
    'low',
    'Create a metric alert rule',
    ['POST /api/v1/metrics/alert-rules'],
  ],
  [
    'metrics.alert_rule.update',
    'low',
    'Change or disable a metric alert rule',
    ['PATCH /api/v1/metrics/alert-rules/:ruleId'],
  ],
  [
    'metrics.alert_rule.delete',
    'low',
    'Delete a metric alert rule',
    ['DELETE /api/v1/metrics/alert-rules/:ruleId'],
  ],
]
