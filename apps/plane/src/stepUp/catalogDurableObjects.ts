import { STEP_UP_WORKER_ROUTE, type StepUpCatalogEntry } from './catalogCommon.js'

export const DO_CLASS_DESTRUCTIVE_ENTRIES: readonly StepUpCatalogEntry[] = [
  [
    'workers.do_class.pre_deploy_restore',
    'critical',
    'Restore a Durable Object pre-deploy snapshot',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-object-classes/:className/pre-deploy-restore`],
  ],
]

export const DO_CLASS_WORKER_ENTRIES: readonly StepUpCatalogEntry[] = [
  [
    'workers.do_class.create',
    'low',
    'Declare a Durable Object class',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-object-classes`],
  ],
  [
    'workers.do_class.delete',
    'high',
    'Delete a Durable Object class',
    [`DELETE ${STEP_UP_WORKER_ROUTE}/durable-object-classes/:className`],
  ],
  [
    'workers.do_class.migrations.apply',
    'high',
    'Apply Durable Object migrations',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-object-classes/migrations`],
  ],
  [
    'workers.do_class.migrations.preview',
    'low',
    'Preview Durable Object migrations',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-object-classes/migrations/preview`],
  ],
  [
    'workers.do_class.pre_deploy_snapshots.list',
    'low',
    'List Durable Object pre-deploy snapshots',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-object-classes/:className/pre-deploy-snapshots`],
  ],
  [
    'workers.do.export',
    'high',
    'Export a Durable Object',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-objects/:className/exports`],
  ],
  [
    'workers.do.export.download',
    'high',
    'Download a Durable Object export',
    [`POST ${STEP_UP_WORKER_ROUTE}/durable-objects/:className/exports/:opId/download-url`],
  ],
]
