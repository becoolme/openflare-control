/**
 * Compile-time coverage between the Console API types and the published Plane
 * OpenAPI schemas.
 *
 * `useConsoleApi.ts` is the Console's typed data-access layer and declares the
 * response shapes pages consume. `plane-openapi.v1.ts` is generated from
 * `docs/openapi.json`, which the Plane regenerates from its live routes. This
 * file ties the two together for every resource that has a published schema,
 * so a renamed or re-typed schema field fails `nuxi typecheck` instead of
 * drifting silently.
 *
 * The checked direction is per schema, because a resource can be narrower on
 * either side:
 *
 * - `schema-consumed`: the generated response is assignable to the Console
 *   type. Use this when the Console reads every field the schema publishes.
 * - `console-subset`: the Console type is assignable to the schema. Use this
 *   when the Console narrows a published field (for example the cell
 *   capability record) or the schema documents fewer required fields than
 *   the Console needs.
 *
 * `consoleOpenApiContract` is read by
 * `test/openapi-generated-contract.test.ts`, which keeps the mapping and the
 * explicit console-only type inventory complete. This file lives under `app/`
 * so the normal Console typecheck actually checks the assertions.
 */
import type {
  AppPreviewSettings as PlaneAppPreviewSettings,
  Cell as PlaneCell,
  ContainerBuildEnvironment as PlaneContainerBuildEnvironment,
  D1Database as PlaneD1Database,
  GitConnection as PlaneGitConnection,
  GitHubApp as PlaneGitHubApp,
  GitHubInstallation as PlaneGitHubInstallation,
  KvNamespace as PlaneKvNamespace,
  MetricSeries as PlaneMetricSeries,
  Op as PlaneOp,
  PreviewSettings as PlanePreviewSettings,
  Preview as PlanePreview,
  Queue as PlaneQueue,
  R2Bucket as PlaneR2Bucket,
  Team as PlaneTeam,
  VersionPreview as PlaneVersionPreview,
  Worker as PlaneWorker,
  WorkerBinding as PlaneWorkerBinding,
  WorkerGitBinding as PlaneWorkerGitBinding,
  Workflow as PlaneWorkflow,
} from '~/types/generated/plane-openapi.v1'
import type {
  AppPreviewSettingsInfo,
  BindingInfo,
  ContainerBuildEnvironmentInfo,
  D1DatabaseInfo,
  GitConnectionInfo,
  GitHubAppInfo,
  GitInstallationInfo,
  GitPreviewInfo,
  GitPreviewSettingsInfo,
  GitRepositoryBindingInfo,
  KvNamespaceInfo,
  MetricSeries,
  OpInfo,
  R2BucketInfo,
  TeamInfo,
  VersionPreviewInfo,
  WorkerInfo,
} from '~/composables/useConsoleApi'
import type { CellInfo } from '~/composables/cellApiTypes'
import type { QueueInfo } from '~/composables/queueApiTypes'
import type { WorkflowInfo } from '~/composables/workflowApiTypes'

/** `true` only when every value of `From` is assignable to `To`. */
type Assignable<From, To> = [From] extends [To] ? true : false

/**
 * Binding responses for resource-backed bindings. `WorkerBinding` also has
 * variants whose `resourceId` is optional (IMAGES, BROWSER and AI);
 * `BindingInfo` requires it because the Console only renders resource links.
 */
type ResourceBackedWorkerBinding = Extract<PlaneWorkerBinding, { resourceId: string }>

export type ConsoleOpenApiContract = {
  AppPreviewSettings: {
    consoleType: 'AppPreviewSettingsInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneAppPreviewSettings, AppPreviewSettingsInfo>
  }
  /**
   * The Console narrows `capabilities` to boolean feature bits plus the
   * structured public TCP pool and Durable Object placement store, while the
   * published fleet response keeps an open capability record. The Console
   * type is the subset.
   */
  Cell: {
    consoleType: 'CellInfo'
    direction: 'console-subset'
    compatible: Assignable<CellInfo, PlaneCell>
  }
  ContainerBuildEnvironment: {
    consoleType: 'ContainerBuildEnvironmentInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneContainerBuildEnvironment, ContainerBuildEnvironmentInfo>
  }
  D1Database: {
    consoleType: 'D1DatabaseInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneD1Database, D1DatabaseInfo>
  }
  GitConnection: {
    consoleType: 'GitConnectionInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneGitConnection, GitConnectionInfo>
  }
  GitHubApp: {
    consoleType: 'GitHubAppInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneGitHubApp, GitHubAppInfo>
  }
  GitHubInstallation: {
    consoleType: 'GitInstallationInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneGitHubInstallation, GitInstallationInfo>
  }
  KvNamespace: {
    consoleType: 'KvNamespaceInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneKvNamespace, KvNamespaceInfo>
  }
  MetricSeries: {
    consoleType: 'MetricSeries'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneMetricSeries, MetricSeries>
  }
  Op: {
    consoleType: 'OpInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneOp, OpInfo>
  }
  Preview: {
    consoleType: 'GitPreviewInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlanePreview, GitPreviewInfo>
  }
  PreviewSettings: {
    consoleType: 'GitPreviewSettingsInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlanePreviewSettings, GitPreviewSettingsInfo>
  }
  Queue: {
    consoleType: 'QueueInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneQueue, QueueInfo>
  }
  R2Bucket: {
    consoleType: 'R2BucketInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneR2Bucket, R2BucketInfo>
  }
  Team: {
    consoleType: 'TeamInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneTeam, TeamInfo>
  }
  VersionPreview: {
    consoleType: 'VersionPreviewInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneVersionPreview, VersionPreviewInfo>
  }
  Worker: {
    consoleType: 'WorkerInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneWorker, WorkerInfo>
  }
  WorkerBinding: {
    consoleType: 'BindingInfo'
    direction: 'schema-consumed'
    compatible: Assignable<ResourceBackedWorkerBinding, BindingInfo>
  }
  WorkerGitBinding: {
    consoleType: 'GitRepositoryBindingInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneWorkerGitBinding, GitRepositoryBindingInfo>
  }
  Workflow: {
    consoleType: 'WorkflowInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneWorkflow, WorkflowInfo>
  }
}

/**
 * Schema name to the Console type that consumes it. A `compatible` value is
 * `true` only when the assignment in `ConsoleOpenApiContract` holds; a broken
 * assignment makes this object fail to satisfy the type.
 */
export const consoleOpenApiContract = {
  AppPreviewSettings: {
    consoleType: 'AppPreviewSettingsInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  Cell: {
    consoleType: 'CellInfo',
    direction: 'console-subset',
    compatible: true,
  },
  ContainerBuildEnvironment: {
    consoleType: 'ContainerBuildEnvironmentInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  D1Database: {
    consoleType: 'D1DatabaseInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  GitConnection: {
    consoleType: 'GitConnectionInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  GitHubApp: {
    consoleType: 'GitHubAppInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  GitHubInstallation: {
    consoleType: 'GitInstallationInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  KvNamespace: {
    consoleType: 'KvNamespaceInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  MetricSeries: {
    consoleType: 'MetricSeries',
    direction: 'schema-consumed',
    compatible: true,
  },
  Op: {
    consoleType: 'OpInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  Preview: {
    consoleType: 'GitPreviewInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  PreviewSettings: {
    consoleType: 'GitPreviewSettingsInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  Queue: { consoleType: 'QueueInfo', direction: 'schema-consumed', compatible: true },
  R2Bucket: { consoleType: 'R2BucketInfo', direction: 'schema-consumed', compatible: true },
  Team: { consoleType: 'TeamInfo', direction: 'schema-consumed', compatible: true },
  VersionPreview: {
    consoleType: 'VersionPreviewInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  Worker: { consoleType: 'WorkerInfo', direction: 'schema-consumed', compatible: true },
  WorkerBinding: { consoleType: 'BindingInfo', direction: 'schema-consumed', compatible: true },
  WorkerGitBinding: {
    consoleType: 'GitRepositoryBindingInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  Workflow: { consoleType: 'WorkflowInfo', direction: 'schema-consumed', compatible: true },
} satisfies ConsoleOpenApiContract
