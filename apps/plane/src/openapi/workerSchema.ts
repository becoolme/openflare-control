/**
 * Worker and pending-template document schemas, split out of schemas.ts under
 * the shrink-only file-size budget. They are re-exported there so registry
 * imports keep working unchanged.
 */
import { named, timestamp } from './schemaSupport.js'
import { z } from 'zod'

export const WorkerPendingTemplate = named(
  'WorkerPendingTemplate',
  z.looseObject({
    name: z.string(),
    attemptId: z.string(),
    deploy: z.looseObject({
      method: z.literal('POST'),
      path: z.string().describe('Concrete template-deployment URL for this Worker.'),
      body: z.looseObject({ attemptId: z.string() }),
    }),
  }),
  'Stored template creation attempt and the exact call required to finish it.'
)

export const Worker = named(
  'Worker',
  z.looseObject({
    workerId: z.string(),
    teamId: z.string(),
    clusterId: z.string(),
    name: z.string(),
    runtime: z.string(),
    status: z.enum(['ACTIVE', 'PENDING_TEMPLATE', 'SUSPENDED', 'DELETED']),
    activeVersionId: z
      .string()
      .nullable()
      .describe(
        'The primary serving version: the highest-percentage traffic-split member, or the single active version.'
      ),
    trafficSplit: z
      .array(
        z.looseObject({
          versionId: z.string(),
          percentage: z.number().int().min(1).max(100),
        })
      )
      .nullable()
      .describe(
        'Gradual deployment: the weighted versions sharing traffic, percentages totalling 100. Null in the single-active-version model.'
      ),
    projectName: z
      .string()
      .nullable()
      .describe('Project this Worker belongs to, or null while it is not assigned to one.'),
    environmentName: z
      .string()
      .nullable()
      .describe(
        'Project environment this Worker belongs to, or null while it is not assigned to one.'
      ),
    entrypoint: z.string(),
    compatibilityDate: z.string(),
    statusReason: z.string().nullable(),
    deployedAt: timestamp,
    labels: z
      .record(z.string(), z.string())
      .describe('Operator-defined metadata attached to this Worker; never sent to cells.'),
    pendingTemplate: WorkerPendingTemplate.optional(),
  })
)
