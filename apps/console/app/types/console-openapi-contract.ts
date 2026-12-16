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
 *   when the Console narrows a published field (for example its provider
 *   union) or the schema documents fewer required fields than the Console
 *   needs (for example R2's bucket id).
 *
 * `consoleOpenApiContract` is read by
 * `test/openapi-generated-contract.test.ts`, which keeps the mapping and the
 * explicit console-only type inventory complete. This file lives under `app/`
 * so the normal Console typecheck actually checks the assertions.
 */
import type {
  AppPreviewSettings as PlaneAppPreviewSettings,
  ContainerBuildEnvironment as PlaneContainerBuildEnvironment,
  D1Database as PlaneD1Database,
  GitConnection as PlaneGitConnection,
  KvNamespace as PlaneKvNamespace,
  PreviewSettings as PlanePreviewSettings,
  Preview as PlanePreview,
  Queue as PlaneQueue,
  R2Bucket as PlaneR2Bucket,
  Team as PlaneTeam,
  VersionPreview as PlaneVersionPreview,
  Worker as PlaneWorker,
  WorkerBinding as PlaneWorkerBinding,
} from '~/types/generated/plane-openapi.v1'
import type {
  AppPreviewSettingsInfo,
  BindingInfo,
  ContainerBuildEnvironmentInfo,
  D1DatabaseInfo,
  GitConnectionInfo,
  GitPreviewInfo,
  GitPreviewSettingsInfo,
  KvNamespaceInfo,
  QueueInfo,
  R2BucketInfo,
  TeamInfo,
  VersionPreviewInfo,
  WorkerInfo,
} from '~/composables/useConsoleApi'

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
    direction: 'console-subset'
    compatible: Assignable<GitConnectionInfo, PlaneGitConnection>
  }
  KvNamespace: {
    consoleType: 'KvNamespaceInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneKvNamespace, KvNamespaceInfo>
  }
  Preview: {
    consoleType: 'GitPreviewInfo'
    direction: 'console-subset'
    compatible: Assignable<GitPreviewInfo, PlanePreview>
  }
  PreviewSettings: {
    consoleType: 'GitPreviewSettingsInfo'
    direction: 'console-subset'
    compatible: Assignable<GitPreviewSettingsInfo, PlanePreviewSettings>
  }
  Queue: {
    consoleType: 'QueueInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneQueue, QueueInfo>
  }
  R2Bucket: {
    consoleType: 'R2BucketInfo'
    direction: 'console-subset'
    compatible: Assignable<R2BucketInfo, PlaneR2Bucket>
  }
  Team: {
    consoleType: 'TeamInfo'
    direction: 'schema-consumed'
    compatible: Assignable<PlaneTeam, TeamInfo>
  }
  VersionPreview: {
    consoleType: 'VersionPreviewInfo'
    direction: 'console-subset'
    compatible: Assignable<VersionPreviewInfo, PlaneVersionPreview>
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
    direction: 'console-subset',
    compatible: true,
  },
  KvNamespace: {
    consoleType: 'KvNamespaceInfo',
    direction: 'schema-consumed',
    compatible: true,
  },
  Preview: {
    consoleType: 'GitPreviewInfo',
    direction: 'console-subset',
    compatible: true,
  },
  PreviewSettings: {
    consoleType: 'GitPreviewSettingsInfo',
    direction: 'console-subset',
    compatible: true,
  },
  Queue: { consoleType: 'QueueInfo', direction: 'schema-consumed', compatible: true },
  R2Bucket: { consoleType: 'R2BucketInfo', direction: 'console-subset', compatible: true },
  Team: { consoleType: 'TeamInfo', direction: 'schema-consumed', compatible: true },
  VersionPreview: {
    consoleType: 'VersionPreviewInfo',
    direction: 'console-subset',
    compatible: true,
  },
  Worker: { consoleType: 'WorkerInfo', direction: 'schema-consumed', compatible: true },
  WorkerBinding: { consoleType: 'BindingInfo', direction: 'schema-consumed', compatible: true },
} satisfies ConsoleOpenApiContract
